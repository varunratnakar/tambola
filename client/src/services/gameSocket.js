// Owns the single socket connection, the saved seat, and all reconnection logic.
//
// Phones freeze the page and drop the connection when the screen goes off. The seat is
// reclaimed with a token on EVERY (re)connect, and the server answers with a full
// `game_state`, so whatever was missed while away is restored.
import { io } from 'socket.io-client';

export const SERVER_URL = (import.meta.env.VITE_SERVER_URL
  || `${window.location.protocol}//${window.location.hostname}:4000`).replace(/\/$/, '');

const SESSION_KEY = 'tambolaSession';
const REPLY_TIMEOUT_MS = 5000;

let socket = null;
let lastWake = 0;
const sessionLostListeners = new Set();

/* -------------------------------- Saved seat -------------------------------- */

export function loadSession() {
  try {
    const session = JSON.parse(sessionStorage.getItem(SESSION_KEY));
    return session?.gameId && session?.token ? session : null;
  } catch (_) {
    return null;
  }
}

export function saveSession(gameId, token) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ gameId, token }));
}

export function clearSession() {
  const session = loadSession();
  if (session) sessionStorage.removeItem(marksKey(session.gameId, session.token));
  sessionStorage.removeItem(SESSION_KEY);
}

const marksKey = (gameId, token) => `tambolaMarks-${gameId}-${token}`;

export function loadMarks() {
  const session = loadSession();
  try {
    return (session && JSON.parse(sessionStorage.getItem(marksKey(session.gameId, session.token)))) || {};
  } catch (_) {
    return {};
  }
}

export function saveMarks(marks) {
  const session = loadSession();
  if (session) sessionStorage.setItem(marksKey(session.gameId, session.token), JSON.stringify(marks));
}

/** Called with a message when the seat can't be recovered. Returns an unsubscribe function. */
export function onSessionLost(listener) {
  sessionLostListeners.add(listener);
  return () => sessionLostListeners.delete(listener);
}

function loseSession(message) {
  clearSession();
  sessionLostListeners.forEach((listener) => listener(message));
}

/* -------------------------------- Connection -------------------------------- */

export function getSocket() {
  if (socket) return socket;

  const s = io(SERVER_URL, {
    transports: ['websocket'],
    timeout: 10000,
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: Infinity,
  });
  socket = s;

  s.on('connect', () => reclaimSeat(s));

  s.on('disconnect', (reason) => {
    // socket.io does not retry by itself when the server closed the connection
    if (reason === 'io server disconnect' && loadSession()) s.connect();
  });

  // The same seat was opened somewhere else (e.g. a duplicated tab): don't fight over it
  s.on('session_replaced', () => loseSession('This game was opened in another tab or window.'));

  return s;
}

/** Leave the current game for good and close the connection. */
export function leaveGame() {
  clearSession();
  const s = socket;
  socket = null;
  if (!s) return;
  if (s.connected) s.emit('leave_game');
  s.disconnect();
}

/** Drop a possibly dead connection and connect again right away, skipping any retry delay. */
function reconnectNow(s) {
  s.disconnect();
  s.connect();
}

function reclaimSeat(s) {
  const session = loadSession();
  if (!session) return;
  s.timeout(REPLY_TIMEOUT_MS).emit('rejoin_game', session, (err, res) => {
    if (s !== socket || loadSession()?.token !== session.token) return; // left meanwhile
    if (err) {
      if (s.connected) reconnectNow(s);
    } else if (res.status !== 'ok') {
      loseSession(res.message);
    }
  });
}

/** Screen on / tab visible / network back: make sure we are really connected. */
function wake() {
  const session = loadSession();
  if (document.visibilityState === 'hidden' || !socket || !session) return;
  if (Date.now() - lastWake < 1000) return; // several wake events arrive together
  lastWake = Date.now();

  const s = socket;
  if (!s.connected) {
    reconnectNow(s);
    return;
  }
  // After a freeze the socket can look connected while the link is long gone - ask the server
  s.timeout(REPLY_TIMEOUT_MS).emit('sync_game', session, (err, res) => {
    if (s !== socket) return;
    if (err) {
      if (s.connected) reconnectNow(s);
    } else if (res.status !== 'ok') {
      reclaimSeat(s);
    }
  });
}

document.addEventListener('visibilitychange', wake);
window.addEventListener('pageshow', wake);
window.addEventListener('focus', wake);
window.addEventListener('online', wake);
