const crypto = require('crypto');
const { generateTickets } = require('./ticket');

const LINE_TYPES = ['topLine', 'middleLine', 'bottomLine'];
const LINE_NAMES = { topLine: 'Top Line', middleLine: 'Middle Line', bottomLine: 'Bottom Line' };

const DEFAULT_TIMINGS = {
  startDelayMs: 5 * 1000,            // game start -> auto-draw begins
  finalClaimsMs: 30 * 1000,          // time to claim after the last number
  abandonedMs: 15 * 60 * 1000,       // nobody connected -> game is removed
  hostLobbyGraceMs: 15 * 60 * 1000,  // host offline before starting -> game is cancelled
  completedRetentionMs: 10 * 60 * 1000, // finished game kept so returning phones see the result
};

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** Error with a stable code, so clients need not match on message text. */
function gameError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The four corners of a ticket: the first and last NUMBER of the top and bottom rows.
 * (The corner cells of the 3x9 grid are usually blank, so they can't be used directly.)
 */
function getCornerNumbers(ticket) {
  return [ticket[0], ticket[2]].flatMap((row) => {
    const numbers = row.filter(Boolean);
    return [numbers[0], numbers[numbers.length - 1]];
  });
}

class GameManager {
  constructor(io, timings = {}) {
    this.io = io;
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.games = new Map(); // gameId -> game object
    this.playerGameMap = new Map(); // socketId -> gameId
  }

  /* ------------------------------ Lookup helpers ------------------------------ */

  getGame(gameId) {
    return this.games.get(typeof gameId === 'string' ? gameId.trim().toUpperCase() : gameId);
  }

  requireGame(gameId) {
    const game = this.getGame(gameId);
    if (!game) throw gameError('GAME_NOT_FOUND', 'Game not found. It may have been cancelled or expired.');
    return game;
  }

  requireHost(gameId, socketId, action) {
    const game = this.requireGame(gameId);
    if (socketId !== game.host) throw gameError('NOT_HOST', `Only the host can ${action}`);
    return game;
  }

  connectedPlayers(game) {
    return Object.values(game.players).filter((p) => !p.disconnected);
  }

  getPlayerList(game) {
    return Object.entries(game.players)
      .filter(([, player]) => !player.left)
      .map(([playerId, player]) => ({
        name: player.name,
        ticketCount: player.tickets.length,
        isHost: playerId === game.host,
        offline: player.disconnected,
      }));
  }

  /** Everything a client needs to draw the game from scratch (first load or after a reconnect). */
  getStateFor(game, socketId) {
    const player = game.players[socketId];
    return {
      gameId: game.id,
      started: game.started,
      completed: game.completed,
      isHost: game.host === socketId,
      tickets: player.tickets,
      players: this.getPlayerList(game),
      prizes: game.prizes,
      totalRevenue: game.totalTicketsSold * game.pricePerTicket,
      pricePerTicket: game.pricePerTicket,
      options: game.options,
      winners: game.winners,
      winnings: player.winnings,
      drawnNumbers: game.drawnNumbers,
      remainingCount: game.remainingNumbers.length,
      autoDrawEnabled: game.autoDrawEnabled,
      penaltySeconds: this.penaltyRemaining(player),
    };
  }

  /* --------------------------- Creating and joining --------------------------- */

  createGame(hostSocketId, hostName, pricePerTicket = 50, numTickets = 1, gameOptions = {}) {
    const name = this.cleanName(hostName);
    const options = gameOptions || {};
    this.leaveGame(hostSocketId);

    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let gameId;
    do {
      gameId = Array.from({ length: 3 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
    } while (this.games.has(gameId));

    const game = {
      id: gameId,
      host: hostSocketId,
      players: {}, // socketId -> player
      drawnNumbers: [],
      remainingNumbers: Array.from({ length: 90 }, (_, i) => i + 1),
      started: false,
      completed: null, // { reason, winners, totalNumbers } once finished
      pricePerTicket: clampInt(pricePerTicket, 0, 1000000, 50),
      totalTicketsSold: 0,
      prizes: { topLine: 0, middleLine: 0, bottomLine: 0, corners: 0, house: 0, houses: [], early5: 0 },
      winners: { topLine: null, middleLine: null, bottomLine: null, corners: null, house: [], early5: null },
      options: {
        enableEarly5: !!options.enableEarly5,
        enableMultipleHouses: !!options.enableMultipleHouses,
        maxHouseWinners: clampInt(options.maxHouseWinners, 1, 20, 3),
        houseReductionPercent: clampInt(options.houseReductionPercent, 0, 100, 50), // each further house pays this much less
        autoDrawInterval: clampInt(options.autoDrawInterval, 3, 120, 15),
        enableBogey: !!options.enableBogey,
      },
      autoDrawEnabled: false,
      autoDrawTimer: null,
      resumeTimer: null,
      resumeAt: 0,
      startTimer: null,
      finalClaimsTimer: null,
      abandonTimer: null,
      hostTimer: null,
      cleanupTimer: null,
      waitingForPlayers: false, // drawing is on hold because nobody is connected
    };

    this.games.set(gameId, game);
    const player = this.addPlayer(game, hostSocketId, name, numTickets);
    return { game, token: player.token };
  }

  cleanName(name) {
    const cleaned = typeof name === 'string' ? name.trim().slice(0, 20) : '';
    if (!cleaned) throw gameError('INVALID_NAME', 'Please enter your name');
    return cleaned;
  }

  addPlayer(game, socketId, name, numTickets) {
    const player = {
      name,
      token: crypto.randomUUID(), // secret that lets this device reclaim its seat
      tickets: generateTickets(clampInt(numTickets, 1, 6, 1)),
      houseTickets: [], // indexes of tickets that already won a full house
      winnings: [],
      penaltyUntil: 0,
      disconnected: false,
      left: false,
    };
    game.players[socketId] = player;
    this.playerGameMap.set(socketId, game.id);
    game.totalTicketsSold += player.tickets.length;
    this.calculatePrizes(game);
    return player;
  }

  joinGame(gameId, socketId, playerName, numTickets = 1) {
    const game = this.requireGame(gameId);

    // Double tap on "Join" - this connection already has a seat
    if (game.players[socketId]) {
      return { game, token: game.players[socketId].token, reconnected: false };
    }

    const name = this.cleanName(playerName);
    const sameName = Object.entries(game.players)
      .find(([, p]) => p.name.toLowerCase() === name.toLowerCase());

    if (sameName) {
      const [oldSocketId, player] = sameName;
      if (!player.disconnected) {
        throw gameError('NAME_TAKEN', `"${player.name}" is already in this game. If that is you, wait a minute and try again; otherwise pick another name.`);
      }
      this.leaveGame(socketId);
      this.moveSeat(game, oldSocketId, socketId);
      return { game, token: player.token, reconnected: true };
    }

    if (game.completed) throw gameError('GAME_OVER', 'This game has already finished.');
    if (game.started) {
      throw gameError('ALREADY_STARTED', 'This game has already started. To rejoin it, enter the exact name you played with.');
    }

    this.leaveGame(socketId);
    const player = this.addPlayer(game, socketId, name, numTickets);
    return { game, token: player.token, reconnected: false };
  }

  /**
   * Reclaim a seat using the token handed out on create/join. Works even while the server
   * still believes the old connection is alive, which is the normal case for a phone that
   * has just been unlocked. Returns the replaced socket id (if any) so it can be closed.
   */
  rejoinGame(gameId, socketId, token) {
    const game = this.requireGame(gameId);
    const entry = token && Object.entries(game.players).find(([, p]) => p.token === token);
    if (!entry) throw gameError('SEAT_NOT_FOUND', 'You are no longer part of this game.');

    const [oldSocketId, player] = entry;
    if (oldSocketId === socketId) return { game, replacedSocketId: null, wasOffline: false };

    const wasOffline = player.disconnected;
    this.moveSeat(game, oldSocketId, socketId);
    return { game, replacedSocketId: wasOffline ? null : oldSocketId, wasOffline };
  }

  moveSeat(game, oldSocketId, socketId) {
    const player = game.players[oldSocketId];
    delete game.players[oldSocketId];
    this.playerGameMap.delete(oldSocketId);

    player.disconnected = false;
    player.left = false;
    game.players[socketId] = player;
    this.playerGameMap.set(socketId, game.id);

    if (game.host === oldSocketId) {
      game.host = socketId;
      clearTimeout(game.hostTimer);
      game.hostTimer = null;
    }

    clearTimeout(game.abandonTimer);
    game.abandonTimer = null;

    // Continue only if drawing was held because everyone was away - never override a pause
    if (game.waitingForPlayers) {
      game.waitingForPlayers = false;
      this.startAutoDraw(game.id);
    }
  }

  /* ---------------------------- Leaving and dropping --------------------------- */

  /** Connection dropped (screen off, bad signal...). The seat and tickets are kept. */
  disconnectPlayer(socketId) {
    const game = this.getGame(this.playerGameMap.get(socketId));
    this.playerGameMap.delete(socketId);
    const player = game?.players[socketId];
    if (!player) return null;

    player.disconnected = true;
    if (game.completed) return null;

    if (socketId === game.host && !game.started) {
      clearTimeout(game.hostTimer);
      game.hostTimer = setTimeout(() => {
        if (!game.started) this.cancelGame(game, 'The host did not come back');
      }, this.timings.hostLobbyGraceMs);
    }
    this.holdIfEmpty(game);
    return { game, player };
  }

  /** Player pressed Exit. */
  leaveGame(socketId) {
    const game = this.getGame(this.playerGameMap.get(socketId));
    this.playerGameMap.delete(socketId);
    const player = game?.players[socketId];
    if (!player) return null;

    if (game.completed) {
      player.disconnected = true;
      return null;
    }
    if (!game.started) {
      if (socketId === game.host) {
        this.cancelGame(game, 'Host cancelled the game');
        return null;
      }
      // Not started yet, so the tickets are simply returned
      delete game.players[socketId];
      game.totalTicketsSold -= player.tickets.length;
      this.calculatePrizes(game);
      return { game, player };
    }

    player.disconnected = true;
    player.left = true;
    if (Object.values(game.players).every((p) => p.left)) {
      this.endGame(game, 'Game ended - no players remaining');
      return null;
    }
    this.holdIfEmpty(game);
    return { game, player };
  }

  /** With nobody connected, stop drawing until someone returns; remove the game if no one does. */
  holdIfEmpty(game) {
    if (this.connectedPlayers(game).length > 0) return;
    // A pause in progress keeps its own timer; startAutoDraw holds if nobody is back by then
    if (game.started && game.remainingNumbers.length > 0 && !game.resumeTimer) {
      this.stopAutoDraw(game.id);
      game.waitingForPlayers = true;
    }
    clearTimeout(game.abandonTimer);
    game.abandonTimer = setTimeout(() => {
      console.log(`Removing abandoned game ${game.id}`);
      this.destroyGame(game);
    }, this.timings.abandonedMs);
  }

  cancelGame(game, reason) {
    this.io.to(game.id).emit('game_cancelled', { reason });
    this.destroyGame(game);
  }

  clearTimers(game) {
    clearInterval(game.autoDrawTimer);
    game.autoDrawTimer = null;
    game.autoDrawEnabled = false;
    for (const name of ['resumeTimer', 'startTimer', 'finalClaimsTimer', 'abandonTimer', 'hostTimer', 'cleanupTimer']) {
      clearTimeout(game[name]);
      game[name] = null;
    }
  }

  destroyGame(game) {
    this.clearTimers(game);
    this.games.delete(game.id);
    Object.keys(game.players).forEach((socketId) => {
      if (this.playerGameMap.get(socketId) === game.id) this.playerGameMap.delete(socketId);
    });
  }

  /* --------------------------------- Game flow --------------------------------- */

  startGame(gameId, socketId) {
    const game = this.requireHost(gameId, socketId, 'start the game');
    if (game.started) throw gameError('ALREADY_STARTED', 'Game already started');
    game.started = true;
    game.startTimer = setTimeout(() => {
      game.startTimer = null;
      if (!game.waitingForPlayers && !game.resumeTimer) this.startAutoDraw(game.id);
    }, this.timings.startDelayMs);
    return game;
  }

  endGame(game, reason) {
    if (game.completed) return;
    this.clearTimers(game);
    game.waitingForPlayers = false;
    game.completed = { reason, winners: game.winners, totalNumbers: game.drawnNumbers.length };
    this.io.to(game.id).emit('game_completed', game.completed);
    game.cleanupTimer = setTimeout(() => this.destroyGame(game), this.timings.completedRetentionMs);
  }

  startAutoDraw(gameId) {
    const game = this.getGame(gameId);
    if (!game || !game.started || game.completed) return false;

    this.stopAutoDraw(gameId, true);
    clearTimeout(game.startTimer);
    game.startTimer = null;
    if (this.checkGameCompletion(gameId) || game.remainingNumbers.length === 0) return false;
    if (this.connectedPlayers(game).length === 0) {
      game.waitingForPlayers = true; // continues when someone reconnects
      return false;
    }

    const interval = game.options.autoDrawInterval;
    game.autoDrawEnabled = true;
    game.autoDrawTimer = setInterval(() => this.drawNextNumber(game), interval * 1000);
    this.io.to(game.id).emit('auto_draw_started', { interval });
    return true;
  }

  stopAutoDraw(gameId, silent = false) {
    const game = this.getGame(gameId);
    if (!game) return;
    game.autoDrawEnabled = false;
    clearInterval(game.autoDrawTimer);
    game.autoDrawTimer = null;
    clearTimeout(game.resumeTimer);
    game.resumeTimer = null;
    game.resumeAt = 0;
    if (!silent) this.io.to(game.id).emit('auto_draw_stopped');
  }

  /** Pause drawing and resume automatically. Never shortens a pause already in progress. */
  pauseAutoDraw(gameId, pauseSeconds = 8) {
    const game = this.getGame(gameId);
    if (!game || !game.started || game.completed) return false;
    if (game.remainingNumbers.length === 0) return false; // nothing left to pause

    const resumeAt = Math.max(game.resumeAt, Date.now() + pauseSeconds * 1000);
    this.stopAutoDraw(gameId);
    game.resumeAt = resumeAt;
    game.resumeTimer = setTimeout(() => this.startAutoDraw(gameId), resumeAt - Date.now());
    return true;
  }

  drawNextNumber(game) {
    const index = Math.floor(Math.random() * game.remainingNumbers.length);
    const [number] = game.remainingNumbers.splice(index, 1);
    game.drawnNumbers.push(number);
    this.io.to(game.id).emit('number_drawn', {
      number,
      drawnNumbers: game.drawnNumbers,
      remainingCount: game.remainingNumbers.length,
    });
    this.checkGameCompletion(game.id);
    return number;
  }

  /** Ends the game if every prize is gone; opens the final claim window after the last number. */
  checkGameCompletion(gameId) {
    const game = this.getGame(gameId);
    if (!game || !game.started) return false;
    if (game.completed) return true;

    const { winners, options } = game;
    const allPrizesClaimed = LINE_TYPES.every((line) => winners[line])
      && winners.corners
      && (!options.enableEarly5 || winners.early5)
      && winners.house.length >= this.housesAvailable(game);

    if (allPrizesClaimed) {
      this.endGame(game, 'Game completed - all prizes have been claimed!');
      return true;
    }

    if (game.remainingNumbers.length === 0 && !game.finalClaimsTimer) {
      this.stopAutoDraw(gameId);
      const seconds = Math.round(this.timings.finalClaimsMs / 1000);
      this.io.to(game.id).emit('final_claims', { seconds });
      game.finalClaimsTimer = setTimeout(
        () => this.endGame(game, 'Game completed - all numbers were drawn'),
        this.timings.finalClaimsMs
      );
    }
    return false;
  }

  /* ----------------------------------- Claims ---------------------------------- */

  penaltyRemaining(player) {
    return Math.max(0, Math.ceil((player.penaltyUntil - Date.now()) / 1000));
  }

  /**
   * Check a claim and record the win. A rejected claim has `falseClaim: true` only when the
   * player's tickets really don't qualify - not when someone else simply got there first.
   */
  validateClaim(gameId, socketId, claimType, lines, markedNumbers) {
    const game = this.requireGame(gameId);
    const player = game.players[socketId];
    if (!player) throw gameError('SEAT_NOT_FOUND', 'You are not connected to this game. Please wait a moment and try again.');

    const reject = (reason, falseClaim = false) => ({ valid: false, reason, falseClaim });
    if (!game.started) return reject('The game has not started yet');
    if (game.completed) return reject('The game is over');

    const penalty = this.penaltyRemaining(player);
    if (penalty > 0) return reject(`Penalty active (${penalty}s)`);

    const { winners, options, prizes } = game;
    const drawn = new Set(game.drawnNumbers);

    // First ticket on which `test(isDone, ticket, index)` passes, or -1
    const findTicket = (test) => player.tickets.findIndex((ticket, index) => {
      const marks = markedNumbers?.[index];
      const marked = new Set(Array.isArray(marks) ? marks : []);
      return test((n) => drawn.has(n) && marked.has(n), ticket, index);
    });

    const win = (ticketIndex, prizeMessage, prizeAmount, extra = {}) => {
      player.winnings.push({ prize: prizeMessage, amount: prizeAmount });
      return { valid: true, playerName: player.name, ticketIndex, prizeMessage, prizeAmount, ...extra };
    };

    if (claimType === 'line') {
      const lineIndex = Array.isArray(lines) ? lines[0] : undefined;
      const lineType = LINE_TYPES[lineIndex];
      if (!lineType) return reject('Invalid line');
      if (winners[lineType]) return reject(`${LINE_NAMES[lineType]} already claimed`);

      const index = findTicket((isDone, ticket) => ticket[lineIndex].filter(Boolean).every(isDone));
      if (index < 0) return reject(`${LINE_NAMES[lineType]} not complete on any ticket`, true);
      winners[lineType] = player.name;
      return win(index, LINE_NAMES[lineType], prizes[lineType], { lineIndex });
    }

    if (claimType === 'corners') {
      if (winners.corners) return reject('Corners already claimed');
      const index = findTicket((isDone, ticket) => getCornerNumbers(ticket).every(isDone));
      if (index < 0) return reject('Corners not complete on any ticket', true);
      winners.corners = player.name;
      return win(index, 'Corners', prizes.corners);
    }

    if (claimType === 'early5') {
      if (!options.enableEarly5) return reject('Early 5 not enabled for this game');
      if (winners.early5) return reject('Early 5 already claimed');
      const index = findTicket((isDone, ticket) => ticket.flat().filter((n) => n && isDone(n)).length >= 5);
      if (index < 0) return reject('Need at least 5 called numbers on one ticket', true);
      winners.early5 = player.name;
      return win(index, 'Early 5', prizes.early5);
    }

    if (claimType === 'house') {
      const houseCount = winners.house.length;
      if (!options.enableMultipleHouses && houseCount > 0) return reject('Full House already claimed');
      if (options.enableMultipleHouses && houseCount >= options.maxHouseWinners) {
        return reject('Maximum Full House winners reached');
      }
      if (player.houseTickets.length === player.tickets.length) {
        return reject('All your tickets have already won a Full House');
      }

      // One house per ticket: a player with several tickets can win once with each
      const index = findTicket((isDone, ticket, i) =>
        !player.houseTickets.includes(i) && ticket.flat().filter(Boolean).every(isDone));
      if (index < 0) return reject('Full House not complete on any remaining ticket', true);

      const housePosition = houseCount + 1;
      const prizeAmount = prizes.houses[houseCount];
      player.houseTickets.push(index);
      winners.house.push({ playerName: player.name, position: housePosition, prizeAmount });
      return win(index, options.enableMultipleHouses ? `Full House #${housePosition}` : 'Full House', prizeAmount, { housePosition });
    }

    return reject('Invalid claim type');
  }

  /** Each ticket can win one house, so there can't be more houses than tickets. */
  housesAvailable(game) {
    const { enableMultipleHouses, maxHouseWinners } = game.options;
    return enableMultipleHouses ? Math.max(1, Math.min(maxHouseWinners, game.totalTicketsSold)) : 1;
  }

  /** Share the pool so each house gets `reductionPercent` less than the one before it. */
  splitHousePool(pool, count, reductionPercent) {
    const weights = Array.from({ length: count }, (_, i) => Math.pow(1 - reductionPercent / 100, i));
    const total = weights.reduce((sum, w) => sum + w, 0);
    const shares = weights.map((w) => Math.floor((pool * w) / total));
    shares[0] += pool - shares.reduce((sum, s) => sum + s, 0); // rounding goes to the first house
    return shares;
  }

  calculatePrizes(game) {
    const revenue = game.totalTicketsSold * game.pricePerTicket;
    const percent = (p) => Math.floor((revenue * p) / 100);
    const { enableEarly5, houseReductionPercent } = game.options;
    const housePool = percent(enableEarly5 ? 35 : 40);
    // The remaining 5% goes to the host as commission
    game.prizes = {
      topLine: percent(15),
      middleLine: percent(15),
      bottomLine: percent(15),
      corners: percent(10),
      house: housePool, // total for all full houses
      houses: this.splitHousePool(housePool, this.housesAvailable(game), houseReductionPercent),
      early5: enableEarly5 ? percent(5) : 0,
    };
  }

  getGameDetails(gameId) {
    const game = this.requireGame(gameId);
    if (game.completed) throw gameError('GAME_OVER', 'This game has already finished.');
    return {
      started: game.started,
      pricePerTicket: game.pricePerTicket,
      prizes: game.prizes,
      playerCount: this.getPlayerList(game).length,
      totalTicketsSold: game.totalTicketsSold,
      totalRevenue: game.totalTicketsSold * game.pricePerTicket,
      options: game.options,
    };
  }
}

module.exports = { GameManager, getCornerNumbers };
