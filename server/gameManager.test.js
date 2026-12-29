const test = require('node:test');
const assert = require('node:assert');
const { GameManager, getCornerNumbers } = require('./gameManager');

const ALL = Array.from({ length: 90 }, (_, i) => i + 1);
const markAll = (tickets) => Object.fromEntries(tickets.map((t, i) => [i, t.flat().filter(Boolean)]));

function setup(t, { options = {}, tickets = 1, timings = {}, drawn = ALL } = {}) {
  const events = [];
  const io = { to: () => ({ emit: (name, data) => events.push([name, data]) }) };
  const manager = new GameManager(io, timings);
  const { game, token } = manager.createGame('host', 'Host', 100, tickets, options);
  const guest = manager.joinGame(game.id, 'guest', 'Guest', 1);
  t.after(() => manager.games.forEach((g) => manager.destroyGame(g)));
  const begin = () => {
    manager.startGame(game.id, 'host');
    game.drawnNumbers = [...drawn];
  };
  const claim = (id, type, lines, marks) =>
    manager.validateClaim(game.id, id, type, lines, marks || markAll(game.players[id].tickets));
  return { manager, game, events, begin, claim, hostToken: token, guestToken: guest.token };
}

test('corners are the first and last numbers of the top and bottom rows', () => {
  const _ = null;
  const ticket = [
    [_, 12, _, 31, 45, _, 62, 77, _],
    [3, _, 25, _, _, 51, _, 78, 84],
    [_, _, 28, 39, _, 58, 69, _, 90],
  ];
  assert.deepStrictEqual(getCornerNumbers(ticket), [12, 77, 28, 90]);
});

test('corners need all four numbers called and marked', (t) => {
  const { game, begin, claim } = setup(t, { drawn: [] });
  begin();
  const corners = getCornerNumbers(game.players.host.tickets[0]);
  assert.strictEqual(claim('host', 'corners').valid, false);
  game.drawnNumbers = corners.slice(0, 3);
  assert.strictEqual(claim('host', 'corners').valid, false);
  game.drawnNumbers = corners;
  assert.strictEqual(claim('host', 'corners', null, { 0: corners.slice(1) }).valid, false);
  assert.strictEqual(claim('host', 'corners', null, { 0: corners }).valid, true);
  assert.strictEqual(claim('guest', 'corners').falseClaim, false); // taken, not a bogey
});

test('multiple houses: one per ticket, reduced prizes, up to the maximum', (t) => {
  const { game, begin, claim } = setup(t, {
    tickets: 3, options: { enableMultipleHouses: true, maxHouseWinners: 3, houseReductionPercent: 25 },
  });
  begin();
  assert.strictEqual(game.prizes.house, 160);
  const wins = [claim('host', 'house'), claim('host', 'house'), claim('guest', 'house')];
  assert.deepStrictEqual(wins.map((w) => w.prizeAmount), [71, 51, 38]);
  assert.deepStrictEqual(wins.map((w) => w.ticketIndex), [0, 1, 0]);
  assert.match(claim('host', 'house').reason, /Maximum/);
});

test('house prizes always add up to exactly the house pool', (t) => {
  const { manager } = setup(t);
  for (const count of [1, 2, 3, 4, 5]) {
    for (const reduction of [0, 25, 50, 75, 100]) {
      for (const pool of [0, 1, 7, 40, 163, 2000]) {
        const shares = manager.splitHousePool(pool, count, reduction);
        assert.strictEqual(shares.length, count);
        assert.strictEqual(shares.reduce((a, b) => a + b, 0), pool);
        assert.ok(shares.every((s, i) => s >= 0 && (i === 0 || s <= shares[i - 1])));
      }
    }
  }
});

test('single house when the option is off', (t) => {
  const { begin, claim } = setup(t);
  begin();
  assert.strictEqual(claim('host', 'house').valid, true);
  assert.strictEqual(claim('guest', 'house').valid, false);
});

test('a claim during a penalty does not consume the prize', (t) => {
  const { game, begin, claim } = setup(t);
  begin();
  game.players.host.penaltyUntil = Date.now() + 5000;
  assert.strictEqual(claim('host', 'line', [0]).valid, false);
  assert.strictEqual(game.winners.topLine, null);
});

test('rejoining keeps tickets and host role even if the old connection looks alive', (t) => {
  const { manager, game, hostToken } = setup(t);
  const { tickets } = game.players.host;
  const result = manager.rejoinGame(game.id, 'host2', hostToken);
  assert.strictEqual(result.replacedSocketId, 'host');
  assert.strictEqual(game.host, 'host2');
  assert.strictEqual(game.players.host2.tickets, tickets);
  assert.strictEqual(manager.disconnectPlayer('host'), null); // late disconnect of the old socket
  assert.strictEqual(game.players.host2.disconnected, false);
  assert.throws(() => manager.rejoinGame(game.id, 'x', 'wrong'), { code: 'SEAT_NOT_FOUND' });
});

test('game waits while every phone is off and continues when one returns', (t) => {
  const { manager, game, begin, guestToken } = setup(t, { drawn: [] });
  begin();
  manager.startAutoDraw(game.id);
  manager.disconnectPlayer('host');
  assert.strictEqual(game.autoDrawEnabled, true);
  manager.disconnectPlayer('guest');
  assert.strictEqual(game.autoDrawEnabled, false);
  assert.strictEqual(game.completed, null);
  manager.rejoinGame(game.id, 'guest2', guestToken);
  assert.strictEqual(game.autoDrawEnabled, true);
});

test('a reconnect does not cancel a pause, and a win does not shorten it', (t) => {
  const { manager, game, begin, guestToken } = setup(t, { drawn: [] });
  begin();
  manager.pauseAutoDraw(game.id, 60);
  const { resumeAt } = game;
  manager.pauseAutoDraw(game.id, 8);
  assert.strictEqual(game.resumeAt, resumeAt);
  manager.disconnectPlayer('guest');
  manager.rejoinGame(game.id, 'guest2', guestToken);
  assert.strictEqual(game.autoDrawEnabled, false);
});

test('host going offline in the lobby does not cancel the game; leaving does', (t) => {
  const { manager, game, hostToken } = setup(t);
  manager.disconnectPlayer('host');
  assert.ok(manager.getGame(game.id));
  manager.rejoinGame(game.id, 'host2', hostToken);
  manager.leaveGame('host2');
  assert.strictEqual(manager.getGame(game.id), undefined);
});

test('joining twice does not sell tickets twice; leaving the lobby refunds them', (t) => {
  const { manager, game } = setup(t);
  manager.joinGame(game.id, 'guest', 'Guest', 1);
  assert.strictEqual(game.totalTicketsSold, 2);
  assert.throws(() => manager.joinGame(game.id, 'other', 'guest', 1), { code: 'NAME_TAKEN' });
  manager.leaveGame('guest');
  assert.strictEqual(game.totalTicketsSold, 1);
});

test('game ends once when all prizes are claimed, with fewer tickets than max houses', (t) => {
  const { manager, game, events, begin, claim } = setup(t, {
    options: { enableMultipleHouses: true, maxHouseWinners: 5 },
  });
  begin();
  [0, 1, 2].forEach((l) => claim('host', 'line', [l]));
  claim('host', 'corners');
  claim('host', 'house');
  assert.strictEqual(manager.checkGameCompletion(game.id), false);
  claim('guest', 'house');
  assert.strictEqual(manager.checkGameCompletion(game.id), true);
  manager.checkGameCompletion(game.id);
  assert.strictEqual(events.filter(([n]) => n === 'game_completed').length, 1);
});

test('a pause survives everyone disconnecting, and drawing waits if it ends meanwhile', (t) => {
  const { manager, game, begin, hostToken } = setup(t, { drawn: [] });
  begin();
  manager.pauseAutoDraw(game.id, 60);
  manager.disconnectPlayer('host');
  manager.disconnectPlayer('guest');
  manager.rejoinGame(game.id, 'host2', hostToken);
  assert.strictEqual(game.autoDrawEnabled, false); // still paused
  manager.disconnectPlayer('host2');
  manager.startAutoDraw(game.id); // what the pause timer does
  assert.strictEqual(game.autoDrawEnabled, false);
  manager.rejoinGame(game.id, 'host3', hostToken);
  assert.strictEqual(game.autoDrawEnabled, true);
});
