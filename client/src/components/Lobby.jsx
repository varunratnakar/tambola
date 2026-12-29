import React, { useState, useEffect } from 'react';
import { getSocket, leaveGame, loadSession, saveSession, clearSession, onSessionLost } from '../services/gameSocket';

function TitleTicket() {
  const cells = ['7', '', '23', '', '45', '', '61', '', '88', '', 'T', 'A', 'M', 'B', 'O', 'L', 'A', '', '', '12', '', '36', '', '54', '', '72', ''];
  return (
    <h1 className="title-ticket" aria-label="Tambola">
      {cells.map((c, i) => (
        <span key={i} aria-hidden="true" className={/[A-Z]/.test(c) ? 'letter' : c ? '' : 'blank'}>{c}</span>
      ))}
    </h1>
  );
}

function PrizeRows({ prizes }) {
  return (
    <div className="rows">
      <div><span>Top Line</span><b>₹{prizes.topLine}</b></div>
      <div><span>Middle Line</span><b>₹{prizes.middleLine}</b></div>
      <div><span>Bottom Line</span><b>₹{prizes.bottomLine}</b></div>
      <div><span>Corners</span><b>₹{prizes.corners}</b></div>
      {prizes.early5 > 0 && <div><span>Early 5</span><b>₹{prizes.early5}</b></div>}
      <div><span>Full House</span><b>{(prizes.houses || [0]).map((p) => `₹${p}`).join(' + ')}</b></div>
    </div>
  );
}

function Lobby({ onStart, notice }) {
  const [screen, setScreen] = useState(loadSession() ? 'rejoining' : 'main'); // 'rejoining', 'main', 'create', 'join', 'gameDetails', 'lobby'
  const [gameCode, setGameCode] = useState('');
  const [error, setError] = useState(notice || null);
  const [loading, setLoading] = useState(false);
  
  // Game settings
  const [pricePerTicket, setPricePerTicket] = useState(50);
  const [gameOptions, setGameOptions] = useState({
    enableEarly5: false,
    enableMultipleHouses: false,
    maxHouseWinners: 3,
    houseReductionPercent: 50,
    autoDrawInterval: 10, // seconds
    enableBogey: false
  });
  
  // Prize tracking
  const [currentPrizes, setCurrentPrizes] = useState({
    topLine: 0,
    middleLine: 0,
    bottomLine: 0,
    corners: 0,
    house: 0,
    early5: 0
  });
  const [totalRevenue, setTotalRevenue] = useState(0);
  
  // Join game data
  const [gameDetails, setGameDetails] = useState(null);
  const [numTickets, setNumTickets] = useState(1);
  const [playerName, setPlayerName] = useState('');
  
  // Lobby data
  const [players, setPlayers] = useState([]);
  const [isHost, setIsHost] = useState(false);
  
  // Connection status
  const [connectionStatus, setConnectionStatus] = useState('disconnected');
  
  const [copied, setCopied] = useState(false);

  const shareCode = async () => {
    const text = `Join my Tambola game with code ${gameCode}: ${window.location.origin}`;
    try {
      if (navigator.share) {
        await navigator.share({ text });
      } else {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch (_) {
      // Sharing dismissed - the code is on screen anyway
    }
  };

  const showLobby = (state) => {
    setGameCode(state.gameId);
    setPlayers(state.players);
    setCurrentPrizes(state.prizes);
    setTotalRevenue(state.totalRevenue);
    setIsHost(state.isHost);
    setScreen('lobby');
  };

  const showMain = (message = null) => {
    setScreen('main');
    setGameCode('');
    setPlayers([]);
    setIsHost(false);
    setGameDetails(null);
    setLoading(false);
    setError(message);
  };

  /** Show the lobby, or go straight to the board if the game is already running. */
  const enterGame = (state) => {
    if (state.started) onStart({ socket: getSocket(), initialState: state });
    else showLobby(state);
  };

  useEffect(() => {
    const socket = getSocket(); // if a seat is saved, connecting reclaims it automatically
    const listeners = {
      game_state: enterGame,
      // Fetch the full state; the `game_state` reply opens the board
      game_started: ({ gameId }) => socket.emit('sync_game', { gameId }),
      players_updated: ({ players }) => setPlayers(players),
      prizes_updated: ({ prizes, totalRevenue: revenue }) => {
        setCurrentPrizes(prizes);
        setTotalRevenue(revenue);
      },
      game_cancelled: ({ reason }) => {
        clearSession();
        showMain(reason);
      },
      connect: () => {
        setConnectionStatus('connected');
        setError((prev) => (prev?.startsWith('Connection') ? null : prev));
      },
      connect_error: () => setConnectionStatus('error'),
      disconnect: () => setConnectionStatus('disconnected'),
    };
    if (socket.connected) setConnectionStatus('connected');
    Object.entries(listeners).forEach(([event, fn]) => socket.on(event, fn));
    const offSessionLost = onSessionLost(showMain);
    return () => {
      Object.entries(listeners).forEach(([event, fn]) => socket.off(event, fn));
      offSessionLost();
    };
  }, []);

  /** Send a request, showing progress and any error. Waits for the connection if needed. */
  const request = (event, payload, onOk) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    getSocket().timeout(10000).emit(event, payload, (err, res) => {
      setLoading(false);
      if (err) setError('Connection failed. Please check your internet connection and try again.');
      else if (res.status !== 'ok') setError(res.message);
      else onOk(res);
    });
  };

  const seated = (res) => {
    saveSession(res.gameId, res.token);
    enterGame(res);
  };

  const handleCreateGame = () => {
    if (!playerName.trim()) {
      setError('Please enter your name');
      return;
    }
    clearSession();
    request('create_game', { hostName: playerName.trim(), pricePerTicket, numTickets, gameOptions }, seated);
  };

  const handleGetGameDetails = () => {
    if (!gameCode.trim()) {
      setError('Please enter a game code');
      return;
    }
    request('get_game_details', { gameId: gameCode }, (res) => {
      setGameDetails(res.gameDetails);
      setScreen('gameDetails');
    });
  };

  const handleJoinGame = () => {
    if (!playerName.trim()) {
      setError('Please enter your name');
      return;
    }
    clearSession();
    request('join_game', { gameId: gameCode, playerName: playerName.trim(), numTickets }, seated);
  };

  const handleStartGame = () => {
    request('start_game', { gameId: gameCode }, () => {});
  };

  // Leave current game and return to main menu
  const handleExitGame = () => {
    if (isHost && players.length > 1 && !window.confirm('You are the host. Leaving cancels the game for everyone. Leave?')) return;
    clearSession();
    getSocket().emit('leave_game');
    showMain();
  };

  const header = (title, back) => (
    <div className="screen-head">
      <button className="back-btn" aria-label="Back" onClick={() => { setError(null); setScreen(back); }}>←</button>
      <h2 className="screen-title">{title}</h2>
    </div>
  );
  const errorText = error && <p className="error-text" role="alert">{error}</p>;
  const nameField = (
    <label>
      <span className="label">Your name</span>
      <input className="field" value={playerName} onChange={(e) => setPlayerName(e.target.value)} maxLength={20} autoComplete="given-name" />
    </label>
  );
  const ticketsField = (price) => (
    <label>
      <span className="label">Your tickets</span>
      <select className="field" value={numTickets} onChange={(e) => setNumTickets(parseInt(e.target.value))}>
        {[1, 2, 3, 4, 5, 6].map((n) => (
          <option key={n} value={n}>{n} {n === 1 ? 'ticket' : 'tickets'} (₹{n * price})</option>
        ))}
      </select>
    </label>
  );
  const setOption = (name, value) => setGameOptions({ ...gameOptions, [name]: value });
  const optionSwitch = (name, label) => (
    <label>
      <span>{label}</span>
      <input type="checkbox" className="switch" checked={gameOptions[name]} onChange={(e) => setOption(name, e.target.checked)} />
    </label>
  );
  const optionSelect = (name, label, choices) => (
    <label>
      <span>{label}</span>
      <select className="mini-select" value={gameOptions[name]} onChange={(e) => setOption(name, parseInt(e.target.value))}>
        {choices.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </label>
  );

  if (screen === 'rejoining') {
    return (
      <div className="screen text-center">
        <TitleTicket />
        <p className="text-xl font-bold">Returning to your game…</p>
        <button className="btn-danger w-full" onClick={handleExitGame}>Exit Game</button>
      </div>
    );
  }

  if (screen === 'main') {
    return (
      <div className="screen" style={{ paddingTop: '12vh' }}>
        <TitleTicket />
        <p className="text-center text-lg">Play Housie with friends and family, each on your own phone.</p>
        {errorText}
        <button className="btn-primary w-full text-xl" onClick={() => setScreen('create')}>Create Game</button>
        <button className="btn-secondary w-full text-xl" onClick={() => setScreen('join')}>Join Game</button>
      </div>
    );
  }

  if (screen === 'create') {
    return (
      <div className="screen">
        {header('Create Game', 'main')}
        {nameField}
        <label>
          <span className="label">Price per ticket (₹)</span>
          <input type="number" inputMode="numeric" min="1" className="field" value={pricePerTicket || ''}
            onChange={(e) => setPricePerTicket(parseInt(e.target.value) || 0)} />
        </label>
        {ticketsField(pricePerTicket)}

        <div className="panel">
          <h3>Options</h3>
          <div className="rows">
            {optionSelect('autoDrawInterval', 'New number every', [[5, '5 seconds'], [7, '7 seconds'], [10, '10 seconds'], [15, '15 seconds'], [20, '20 seconds'], [30, '30 seconds']])}
            {optionSwitch('enableEarly5', 'Early 5 prize')}
            {optionSwitch('enableMultipleHouses', 'Several Full Houses')}
            {gameOptions.enableMultipleHouses && optionSelect('maxHouseWinners', 'Number of Full Houses', [[2, '2'], [3, '3'], [4, '4'], [5, '5']])}
            {gameOptions.enableMultipleHouses && optionSelect('houseReductionPercent', 'Each one pays', [[25, '25% less'], [50, '50% less'], [75, '75% less']])}
            {optionSwitch('enableBogey', '20s penalty for false claims')}
          </div>
        </div>

        {errorText}
        <button className="btn-primary w-full text-lg" onClick={handleCreateGame} disabled={loading}>
          {loading ? 'Creating…' : 'Create Game'}
        </button>

        <div className="panel">
          <h3>How ticket money is shared</h3>
          <div className="rows">
            <div><span>Top, Middle and Bottom Line</span><b>15% each</b></div>
            <div><span>Corners</span><b>10%</b></div>
            {gameOptions.enableEarly5 && <div><span>Early 5</span><b>5%</b></div>}
            <div><span>Full House{gameOptions.enableMultipleHouses ? 's, shared' : ''}</span><b>{gameOptions.enableEarly5 ? '35%' : '40%'}</b></div>
            <div><span>Host</span><b>5%</b></div>
          </div>
        </div>
      </div>
    );
  }

  if (screen === 'join') {
    return (
      <form className="screen" onSubmit={(e) => { e.preventDefault(); handleGetGameDetails(); }}>
        {header('Join Game', 'main')}
        <label>
          <span className="label">Game code</span>
          <input
            className="field"
            style={{ textAlign: 'center', fontSize: '2.5rem', fontWeight: 800, letterSpacing: '0.2em' }}
            placeholder="ABC"
            value={gameCode}
            onChange={(e) => setGameCode(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))}
            maxLength={3}
            autoComplete="off"
            autoCapitalize="characters"
          />
        </label>
        {errorText}
        <button type="submit" className="btn-primary w-full text-lg" disabled={gameCode.length !== 3 || loading}>
          {loading ? 'Checking…' : 'Find Game'}
        </button>
      </form>
    );
  }

  // Game info before joining
  if (screen === 'gameDetails' && gameDetails) {
    const { options, prizes, started, pricePerTicket: price } = gameDetails;
    return (
      <div className="screen">
        {header(`Game ${gameCode}`, 'join')}
        {started && (
          <p className="panel font-semibold">
            This game is already running. If you were playing, enter the same name to get your tickets back.
          </p>
        )}
        {nameField}
        {!started && ticketsField(price)}
        {errorText}
        <button className="btn-primary w-full text-lg" onClick={handleJoinGame} disabled={loading}>
          {loading ? 'Joining…' : started ? 'Rejoin Game' : `Join for ₹${numTickets * price}`}
        </button>

        <div className="panel">
          <h3>About this game</h3>
          <div className="rows">
            <div><span>Players</span><b>{gameDetails.playerCount}</b></div>
            <div><span>Ticket price</span><b>₹{price}</b></div>
            <div><span>New number every</span><b>{options.autoDrawInterval} seconds</b></div>
            {options.enableMultipleHouses && <div><span>Full Houses</span><b>up to {options.maxHouseWinners}</b></div>}
            {options.enableBogey && <div><span>False claims</span><b>20s penalty</b></div>}
          </div>
        </div>

        <div className="panel">
          <h3>Prizes so far</h3>
          <PrizeRows prizes={prizes} />
          <p className="mt-2 text-sm">Prizes grow as more players join.</p>
        </div>
      </div>
    );
  }

  // Waiting for the game to start
  if (screen === 'lobby') {
    return (
      <div className="screen">
        <div className="code-card">
          <div>Game code</div>
          <div className="code">{gameCode}</div>
          <button onClick={shareCode}>{copied ? 'Copied!' : 'Share invite'}</button>
        </div>

        <div className="panel">
          <h3>Players ({players.length})</h3>
          <div className="rows">
            {players.map((player) => (
              <div key={player.name}>
                <span>
                  {player.name}
                  {player.isHost && <span className="tag">Host</span>}
                  {player.offline && <span className="tag">📵 Offline</span>}
                </span>
                <b>{player.ticketCount} {player.ticketCount === 1 ? 'ticket' : 'tickets'}</b>
              </div>
            ))}
          </div>
        </div>

        {connectionStatus !== 'connected' && <p className="error-text">Connection lost. Reconnecting…</p>}
        {errorText}

        {isHost ? (
          <button className="btn-primary w-full text-xl" onClick={handleStartGame} disabled={loading || connectionStatus !== 'connected'}>
            Start Game
          </button>
        ) : (
          <p className="text-center text-lg font-semibold">You're in! Waiting for the host to start.</p>
        )}

        <div className="panel">
          <h3>Prizes (₹{totalRevenue} collected)</h3>
          <PrizeRows prizes={currentPrizes} />
        </div>

        <button className="btn-danger w-full" onClick={handleExitGame}>Exit Game</button>
      </div>
    );
  }

  return null;
}

export default Lobby;
