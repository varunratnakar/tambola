// Tambola Multiplayer Game Server
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const ttsRouter = require('./ttsRouter');

const { GameManager } = require('./gameManager');

const PENALTY_SECONDS = 20;   // cooldown after a false claim (Bogey option)
const WIN_PAUSE_SECONDS = 8;  // break in drawing to announce a winner
const HOST_PAUSE_SECONDS = 60;

const app = express();
app.use(cors());
app.use(express.json()); // Parse JSON bodies

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  transports: ['websocket'],
  // Dropped connections are cheap: the seat is kept and the client reclaims it with its token
  pingInterval: 25000,
  pingTimeout: 30000
});

const PORT = process.env.PORT || 4000;

const gameManager = new GameManager(io);

// Basic health check
app.get('/', (_, res) => res.send('Tambola server is running'));

// ElevenLabs TTS proxy
app.use('/api/tts', ttsRouter);

/** Tell everyone in the room about the current players and prizes. */
function broadcastLobby(game) {
  io.to(game.id).emit('players_updated', { players: gameManager.getPlayerList(game) });
  io.to(game.id).emit('prizes_updated', {
    prizes: game.prizes,
    totalTicketsSold: game.totalTicketsSold,
    totalRevenue: game.totalTicketsSold * game.pricePerTicket
  });
}

io.on('connection', (socket) => {
  console.log('A user connected', socket.id);

  /**
   * Register a handler that returns the reply payload. Malformed messages or errors are
   * reported to the sender and can never bring the server (and every game on it) down.
   */
  const on = (event, handler) => {
    socket.on(event, (...args) => {
      const last = args[args.length - 1];
      const cb = typeof last === 'function' ? last : () => {};
      const payload = args[0] && typeof args[0] === 'object' ? args[0] : {};
      try {
        cb({ status: 'ok', ...handler(payload) });
      } catch (err) {
        if (!err.code) console.error(`Error handling ${event}:`, err);
        cb({ status: 'error', code: err.code, message: err.message });
      }
    });
  };

  const sendState = (game) => socket.emit('game_state', gameManager.getStateFor(game, socket.id));

  /** Leave any game this connection was in before (used when creating/joining another). */
  const leaveCurrentGame = () => {
    const previousId = gameManager.playerGameMap.get(socket.id);
    if (!previousId) return;
    socket.leave(previousId);
    const result = gameManager.leaveGame(socket.id);
    if (result) {
      io.to(result.game.id).emit('player_left', { playerName: result.player.name });
      broadcastLobby(result.game);
    }
  };

  on('create_game', ({ hostName, pricePerTicket, numTickets, gameOptions }) => {
    gameManager.cleanName(hostName); // validate before giving up the current game
    leaveCurrentGame();
    const { game, token } = gameManager.createGame(socket.id, hostName, pricePerTicket, numTickets, gameOptions);
    socket.join(game.id);
    broadcastLobby(game);
    return { token, ...gameManager.getStateFor(game, socket.id) };
  });

  on('get_game_details', ({ gameId }) => ({ gameDetails: gameManager.getGameDetails(gameId) }));

  on('join_game', ({ gameId, playerName, numTickets }) => {
    const target = gameManager.requireGame(gameId);
    if (gameManager.playerGameMap.get(socket.id) !== target.id) leaveCurrentGame();
    const { game, token, reconnected } = gameManager.joinGame(gameId, socket.id, playerName, numTickets);
    socket.join(game.id);
    if (reconnected) {
      socket.to(game.id).emit('player_reconnected', { playerName: game.players[socket.id].name });
    }
    broadcastLobby(game);
    return { token, reconnected, ...gameManager.getStateFor(game, socket.id) };
  });

  // Reclaim a seat after the connection dropped (phone locked, network change, page reload)
  on('rejoin_game', ({ gameId, token }) => {
    const { game, replacedSocketId, wasOffline } = gameManager.rejoinGame(gameId, socket.id, token);
    if (replacedSocketId) {
      const oldSocket = io.sockets.sockets.get(replacedSocketId);
      if (oldSocket) {
        oldSocket.emit('session_replaced');
        oldSocket.disconnect(true);
      }
    }
    socket.join(game.id);
    if (wasOffline) {
      socket.to(game.id).emit('player_reconnected', { playerName: game.players[socket.id].name });
    }
    broadcastLobby(game);
    sendState(game);
  });

  // Full refresh; also used by clients to check that the connection is really alive
  on('sync_game', ({ gameId }) => {
    const game = gameManager.requireGame(gameId);
    if (!game.players[socket.id]) {
      throw Object.assign(new Error('You are not connected to this game'), { code: 'SEAT_NOT_FOUND' });
    }
    sendState(game);
  });

  on('start_game', ({ gameId }) => {
    const game = gameManager.startGame(gameId, socket.id);
    io.to(game.id).emit('game_started', { gameId: game.id });
  });

  on('leave_game', () => leaveCurrentGame());

  on('claim', ({ gameId, claimType, lines, markedNumbers }) => {
    const result = gameManager.validateClaim(gameId, socket.id, claimType, lines, markedNumbers);
    const game = gameManager.getGame(gameId);
    const player = game.players[socket.id];

    if (result.valid) {
      io.to(game.id).emit('claim_success', { playerId: socket.id, claimType, winners: game.winners, ...result });
      // Pause unless that was the last prize, in which case the game ends
      if (!gameManager.checkGameCompletion(game.id)) {
        gameManager.pauseAutoDraw(game.id, WIN_PAUSE_SECONDS);
      }
    } else {
      socket.emit('claim_failed', { reason: result.reason });
      if (game.options.enableBogey && result.falseClaim) {
        player.penaltyUntil = Date.now() + PENALTY_SECONDS * 1000;
        socket.emit('penalty_started', { seconds: PENALTY_SECONDS });
        io.to(game.id).emit('bogey_called', { playerName: player.name, reason: result.reason });
      }
    }
    return result;
  });

  on('pause_game', ({ gameId }) => {
    const game = gameManager.requireHost(gameId, socket.id, 'pause the game');
    if (gameManager.pauseAutoDraw(game.id, HOST_PAUSE_SECONDS)) io.to(game.id).emit('game_paused');
  });

  on('resume_game', ({ gameId }) => {
    const game = gameManager.requireHost(gameId, socket.id, 'resume the game');
    if (gameManager.startAutoDraw(game.id)) io.to(game.id).emit('game_resumed');
  });

  socket.on('disconnect', (reason) => {
    console.log('User disconnected', socket.id, 'Reason:', reason);
    const result = gameManager.disconnectPlayer(socket.id);
    if (result) {
      io.to(result.game.id).emit('player_disconnected', { playerName: result.player.name });
      broadcastLobby(result.game);
    }
  });
});

server.listen(PORT, () => console.log(`Tambola server listening on port ${PORT}`));
