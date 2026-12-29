import React, { useEffect, useRef, useState } from 'react';
import voiceService from '../services/voiceService';
import { leaveGame, loadMarks, saveMarks, onSessionLost } from '../services/gameSocket';
import useWakeLock from '../services/useWakeLock';

const THEMES = [
  ['classic', '🎟️ Classic'],
  ['simple', '🎨 Simple'],
  ['harrypotter', '🧙‍♂️ Harry Potter'],
  ['fun', '🎉 Fun'],
  ['kids', '🎈 Kids'],
  ['professional', '💼 Professional'],
];

function loadTheme() {
  const saved = localStorage.getItem('tambolaTheme');
  return THEMES.some(([id]) => id === saved) ? saved : 'classic';
}

function NumberGrid({ drawnNumbers }) {
  const latest = drawnNumbers.at(-1);
  return (
    <div className="panel">
      <div className="board-grid">
        {Array.from({ length: 90 }, (_, i) => i + 1).map((n) => (
          <span key={n} className={n === latest ? 'latest' : drawnNumbers.includes(n) ? 'called' : ''}>{n}</span>
        ))}
      </div>
    </div>
  );
}

/** Always-visible strip with the number just called, the ones before it, and the game status. */
function CallerBar({ drawn, latestKey, remaining, paused, connected, penalty }) {
  const latest = drawn.at(-1);
  const [status, alert] = !connected ? ['Connection lost. Reconnecting…', true]
    : penalty > 0 ? [`Penalty: ${penalty}s before you can claim`, true]
    : paused ? ['Game paused', true]
    : !latest ? ['First number coming up…', false]
    : remaining === 0 ? ['All numbers called. Last claims!', true]
    : [`${remaining} numbers left`, false];
  return (
    <div className="caller">
      <div key={latestKey} className={`caller-now ${latest ? '' : 'empty'}`} aria-live="polite">{latest ?? '…'}</div>
      <div className="caller-body">
        {drawn.length > 1 && (
          <div className="caller-recent" aria-label="Previous numbers">
            {drawn.slice(-6, -1).reverse().map((n) => <span key={n}>{n}</span>)}
          </div>
        )}
        <div className={`caller-status ${alert ? 'alert' : ''}`}>{status}</div>
      </div>
    </div>
  );
}

function PrizeButton({ kind, label, amount, winner, claimed, disabled, onClaim }) {
  return (
    <button
      className={`prize-btn ${kind} ${claimed ? 'claimed' : disabled ? 'disabled' : ''}`}
      onClick={onClaim}
      disabled={claimed || disabled}
    >
      <div className="prize-text">{label}</div>
      {claimed
        ? <div className="prize-winner">🏆 {winner}</div>
        : <div className="prize-amount">₹{amount}</div>}
    </button>
  );
}

function PlayerGameView({ tickets, marked, onCell, latestNumberKey, drawn, gamePrizes, winners, handleClaim, voiceEnabled, onVoiceToggle, connected, paused, gameOptions, remainingNumbers, theme, onThemeChange, gameStarted, isHost, socket, gameId, penaltyRemaining, onExit }) {
  const [showCalled, setShowCalled] = useState(false);
  if (!tickets || tickets.length === 0) return null;

  const disabled = !gameStarted || !connected || penaltyRemaining > 0;
  const housesWon = winners.house.length;
  const maxHouses = gamePrizes.houses.length;
  const lines = [['topLine', 'Top Line'], ['middleLine', 'Middle Line'], ['bottomLine', 'Bottom Line']];

  return (
    <div className={`player-game-container theme-${theme}`}>
      <CallerBar
        drawn={drawn}
        latestKey={latestNumberKey}
        remaining={remainingNumbers}
        paused={paused}
        connected={connected}
        penalty={penaltyRemaining}
      />

      {showCalled && <NumberGrid drawnNumbers={drawn} />}

      <div className="tickets-section">
        <div className={`tickets-container-new tickets-${theme}`}>
          {tickets.map((ticket, index) => {
            const marks = marked[index] || [];
            return (
              <div key={index} className={`ticket-wrapper ticket-${theme}`}>
                <div className={`ticket-header header-${theme}`}>
                  <span className="ticket-number">Ticket {index + 1}</span>
                  <span>{marks.length} of 15</span>
                </div>
                <div className={`ticket-grid-new grid-${theme}`}>
                  {ticket.map((row, rowIdx) => (
                    <div key={rowIdx} className="ticket-row">
                      {row.map((num, colIdx) => (num ? (
                        <button
                          key={colIdx}
                          onClick={() => onCell(num, index)}
                          aria-pressed={marks.includes(num)}
                          className={`ticket-cell ${marks.includes(num) ? 'marked-cell' : 'number-cell'}`}
                        >
                          {num}
                        </button>
                      ) : <div key={colIdx} className="ticket-cell empty-cell" />))}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className={`prize-section prize-${theme}`}>
        <div className={`prize-buttons-grid ${gameOptions.enableEarly5 ? '' : 'no-early5'}`}>
          {lines.map(([id, label], i) => (
            <PrizeButton key={id} kind="line-btn" label={label} amount={gamePrizes[id]} winner={winners[id]}
              claimed={!!winners[id]} disabled={disabled} onClaim={() => handleClaim('line', i)} />
          ))}
          <PrizeButton kind="special-btn" label="Corners" amount={gamePrizes.corners} winner={winners.corners}
            claimed={!!winners.corners} disabled={disabled} onClaim={() => handleClaim('corners')} />
          {gameOptions.enableEarly5 && (
            <PrizeButton kind="early5-btn" label="Early 5" amount={gamePrizes.early5} winner={winners.early5}
              claimed={!!winners.early5} disabled={disabled} onClaim={() => handleClaim('early5')} />
          )}
          <PrizeButton kind="house-btn"
            label={maxHouses > 1 && housesWon < maxHouses ? `Full House ${housesWon + 1} of ${maxHouses}` : 'Full House'}
            amount={gamePrizes.houses[Math.min(housesWon, maxHouses - 1)]}
            winner={winners.house.map((w) => w.playerName).join(', ')}
            claimed={housesWon >= maxHouses} disabled={disabled} onClaim={() => handleClaim('house')} />
        </div>
      </div>

      <div className="toolbar">
        <button className={`tool ${showCalled ? 'on' : ''}`} aria-pressed={showCalled} onClick={() => setShowCalled((v) => !v)}>
          All numbers
        </button>
        {voiceService.isSupported() && (
          <button className="tool" aria-label={voiceEnabled ? 'Turn voice off' : 'Turn voice on'} onClick={onVoiceToggle}>
            {voiceEnabled ? '🔊' : '🔇'}
          </button>
        )}
        <select className="tool" aria-label="Ticket theme" value={theme} onChange={(e) => onThemeChange(e.target.value)}>
          {THEMES.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        {isHost && drawn.length > 0 && remainingNumbers > 0 && (
          <button className={`tool ${paused ? 'on' : ''}`} onClick={() => socket.emit(paused ? 'resume_game' : 'pause_game', { gameId })}>
            {paused ? '▶️ Resume' : '⏸️ Pause'}
          </button>
        )}
        <button className="tool exit" onClick={onExit}>Exit</button>
      </div>
    </div>
  );
}

function GameBoard({ socket, initialState, onBackToLobby }) {
  const { gameId, isHost } = initialState;
  // Multiple tickets support enabled
  const [drawn, setDrawn] = useState(initialState.drawnNumbers);
  const [tickets, setTickets] = useState(initialState.tickets);
  const [latestNumberKey, setLatestNumberKey] = useState(0); // For triggering animations
  const [remainingNumbers, setRemainingNumbers] = useState(initialState.remainingCount); // Track numbers left to draw
  const [marked, setMarked] = useState(loadMarks); // Object with ticketIndex as key and array of marked numbers as value
  const [gameStarted, setGameStarted] = useState(initialState.started);
  const [gameCompleted, setGameCompleted] = useState(!!initialState.completed);
  const [gameEndInfo, setGameEndInfo] = useState(initialState.completed);
  const [gameCancelled, setGameCancelled] = useState(false);
  const [cancelReason, setCancelReason] = useState('');

  // Prize and winner tracking
  const [gamePrizes, setGamePrizes] = useState(initialState.prizes);
  const [winners, setWinners] = useState(initialState.winners);
  const [gameOptions] = useState(initialState.options);
  const [myWinnings, setMyWinnings] = useState(initialState.winnings);
  const [pricePerTicket] = useState(initialState.pricePerTicket);
  
  // Auto-draw status (server-managed)
  const [autoDrawEnabled, setAutoDrawEnabled] = useState(initialState.autoDrawEnabled);
  
  // Voice announcement controls
  const initialVoiceStatus = voiceService.getStatus();
  const [voiceEnabled, setVoiceEnabled] = useState(initialVoiceStatus.isEnabled);
  
  // Theme selection
  const [theme, setTheme] = useState(loadTheme);
  const changeTheme = (next) => {
    setTheme(next);
    localStorage.setItem('tambolaTheme', next);
  };
  
  // Connection status
  const [connectionStatus, setConnectionStatus] = useState('connected');

  // Non-blocking toast notifications
  const [notifications, setNotifications] = useState([]);

  // Penalty / cooldown
  const [penaltyRemaining, setPenaltyRemaining] = useState(initialState.penaltySeconds);

  // Ref so toggling the voice doesn't re-register every socket listener
  const voiceEnabledRef = useRef(voiceEnabled);
  voiceEnabledRef.current = voiceEnabled;
  const announce = (message) => {
    if (voiceEnabledRef.current && voiceService.isSupported()) voiceService.announceEvent(message);
  };

  useWakeLock(!gameCompleted && !gameCancelled);

  // Marks survive a page reload (phones often discard background tabs)
  useEffect(() => saveMarks(marked), [marked]);

  const exitGame = () => {
    leaveGame();
    onBackToLobby();
  };

  const confirmExit = () => {
    if (window.confirm('Leave this game?')) exitGame();
  };

  const addNotification = (message, type = 'info', duration = 3500) => {
    const id = Date.now() + Math.random();
    setNotifications(prev => [...prev.slice(-1), { id, message, type }]);
    setTimeout(() => {
      setNotifications(prev => prev.filter(n => n.id !== id));
    }, duration);
  };

  // Announce game start
  useEffect(() => {
    if (gameStarted && voiceEnabled && voiceService.isSupported()) {
      // Only announce once when game starts
      const hasAnnounced = sessionStorage.getItem(`game-start-announced-${gameId}`);
      if (!hasAnnounced) {
        voiceService.announceEvent('The game has started. Good luck everyone!');
        sessionStorage.setItem(`game-start-announced-${gameId}`, 'true');
      }
    }
  }, [gameStarted, voiceEnabled, gameId]);

  useEffect(() => {
    // Full refresh after a reconnect: catches up on everything missed while away
    const onGameState = (state) => {
      setConnectionStatus('connected');
      setTickets(state.tickets);
      setDrawn(state.drawnNumbers);
      setRemainingNumbers(state.remainingCount);
      setGameStarted(state.started);
      setGamePrizes(state.prizes);
      setWinners(state.winners);
      setMyWinnings(state.winnings);
      setAutoDrawEnabled(state.autoDrawEnabled);
      setPenaltyRemaining(state.penaltySeconds);
      if (state.completed) {
        setGameEndInfo(state.completed);
        setGameCompleted(true);
      }
    };

    // Only `game_state` marks us connected again: until then the seat isn't reclaimed
    const onDisconnect = () => setConnectionStatus('disconnected');

    const onNumber = ({ number, drawnNumbers, remainingCount, autoDrawn }) => {
      if (drawnNumbers) {
        setDrawn(drawnNumbers);
      } else {
      setDrawn((prev) => [...prev, number]);
      }
      setLatestNumberKey(prev => prev + 1); // Trigger animation by changing key
      setGameStarted(true);
      
      // Update remaining numbers count
      if (typeof remainingCount === 'number') {
        setRemainingNumbers(remainingCount);
      }
      
      // Announce the number with voice
      if (voiceEnabledRef.current && voiceService.isSupported()) {
        voiceService.announceNumber(number);
      }
    };
    
    const onClaimSuccess = ({ playerId, playerName, prizeMessage, prizeAmount, winners: allWinners }) => {
      announce(`Congratulations ${playerName}! ${prizeMessage} claimed!`);
      addNotification(`🎉 ${playerName} won ${prizeMessage}!`, 'success');
      setWinners(allWinners);
      if (playerId === socket.id) {
        setMyWinnings(prev => [...prev, { prize: prizeMessage, amount: prizeAmount }]);
      }
    };

    const listeners = {
      game_state: onGameState,
      disconnect: onDisconnect,
      number_drawn: onNumber,
      claim_success: onClaimSuccess,
      claim_failed: ({ reason }) => addNotification(`😅 ${reason} – Keep trying!`, 'error'),
      game_completed: (info) => {
        setGameEndInfo(info);
        setGameCompleted(true);
        announce(info.reason);
      },
      game_cancelled: ({ reason }) => {
        setGameCancelled(true);
        setCancelReason(reason);
      },
      prizes_updated: ({ prizes }) => setGamePrizes(prizes),
      final_claims: ({ seconds }) => {
        addNotification(`⏰ All numbers called! ${seconds} seconds left to claim`, 'info', 10000);
        announce('All numbers have been called. Make your final claims!');
      },
      player_left: ({ playerName }) => addNotification(`👋 ${playerName} left the game`, 'info'),
      player_disconnected: ({ playerName }) => addNotification(`📵 ${playerName} is offline - their tickets are saved`, 'info'),
      player_reconnected: ({ playerName }) => addNotification(`✅ ${playerName} is back`, 'info'),
      bogey_called: ({ playerName, reason }) => {
        addNotification(`🚫 Bogey! ${playerName} made a false claim (${reason})`, 'error');
        announce(`Bogey! ${playerName} made a false claim.`);
      },
      penalty_started: ({ seconds }) => setPenaltyRemaining(seconds),
      game_paused: () => {
        addNotification('⏸️ Game Paused', 'info');
        announce('The game is paused.');
      },
      game_resumed: () => {
        addNotification('▶️ Game Resumed', 'success');
        announce('The game has resumed.');
      },
      auto_draw_started: () => setAutoDrawEnabled(true),
      auto_draw_stopped: () => setAutoDrawEnabled(false),
    };

    Object.entries(listeners).forEach(([event, fn]) => socket.on(event, fn));
    const offSessionLost = onSessionLost(onBackToLobby);
    // Catch anything that happened between leaving the lobby and mounting the board
    socket.emit('sync_game', { gameId });

    return () => {
      Object.entries(listeners).forEach(([event, fn]) => socket.off(event, fn));
      offSessionLost();
    };
  }, [socket, gameId]);

  // Return to lobby when game is cancelled
  useEffect(() => {
    if (!gameCancelled) return;
    const timer = setTimeout(exitGame, 3000);
    return () => clearTimeout(timer);
  }, [gameCancelled]);

  const toggleMark = (n, ticketIndex) => {
    setMarked((prev) => {
      const currentMarked = prev[ticketIndex] || [];
      const newMarked = currentMarked.includes(n) 
        ? currentMarked.filter((x) => x !== n) 
        : [...currentMarked, n];
      return { ...prev, [ticketIndex]: newMarked };
    });
  };
  
  const handleClaim = (type, lineIndex = null) => {
    const payload = { gameId, claimType: type, markedNumbers: marked };
    if (type === 'line' && lineIndex !== null) {
      payload.lines = [lineIndex];
    }
    socket.emit('claim', payload, (res) => {
      if (res.status === 'error') addNotification(`⚠️ ${res.message}`, 'error');
    });
  };

  // Force default voice mode to AI on initial mount
  useEffect(() => {
    if (voiceService.getStatus().mode !== 'ai') {
      voiceService.setMode('ai');
    }
  }, []);

  // Countdown for penalty
  useEffect(() => {
    if (penaltyRemaining <= 0) return;
    const timer = setInterval(() => {
      setPenaltyRemaining(prev => {
        if (prev <= 1) {
          clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [penaltyRemaining]);

  const connected = connectionStatus === 'connected';
  const paused = drawn.length > 0 && remainingNumbers > 0 && !autoDrawEnabled;

  return (
    <div>
      {notifications.length > 0 && !gameCompleted && (
        <div className="toasts" role="status">
          {notifications.map((n) => (
            <div key={n.id} className={`toast animate-slide-down ${n.type}`}>{n.message}</div>
          ))}
        </div>
      )}

      {gameCancelled ? (
        <div className="screen">
          <div className="panel text-center">
            <h2 className="screen-title mb-2">Game cancelled</h2>
            <p>{cancelReason}. Taking you back to the lobby…</p>
          </div>
        </div>
      ) : gameCompleted && gameEndInfo ? (
        <GameSummary info={gameEndInfo} winnings={myWinnings} ticketCount={tickets.length} pricePerTicket={pricePerTicket} onExit={exitGame} />
      ) : (
        <PlayerGameView
          tickets={tickets}
          marked={marked}
          onCell={toggleMark}
          latestNumberKey={latestNumberKey}
          drawn={drawn}
          gamePrizes={gamePrizes}
          winners={winners}
          handleClaim={handleClaim}
          voiceEnabled={voiceEnabled}
          onVoiceToggle={() => setVoiceEnabled(voiceService.toggle())}
          connected={connected}
          paused={paused}
          gameOptions={gameOptions}
          remainingNumbers={remainingNumbers}
          theme={theme}
          onThemeChange={changeTheme}
          gameStarted={gameStarted}
          isHost={isHost}
          socket={socket}
          gameId={gameId}
          penaltyRemaining={penaltyRemaining}
          onExit={confirmExit}
        />
      )}
    </div>
  );
}

function GameSummary({ info, winnings, ticketCount, pricePerTicket, onExit }) {
  const { winners } = info;
  const won = winnings.reduce((sum, w) => sum + w.amount, 0);
  const cost = ticketCount * pricePerTicket;
  const net = won - cost;
  const results = [
    ['Top Line', winners.topLine],
    ['Middle Line', winners.middleLine],
    ['Bottom Line', winners.bottomLine],
    ['Corners', winners.corners],
    ['Early 5', winners.early5],
    ...winners.house.map((w) => [winners.house.length > 1 ? `Full House ${w.position}` : 'Full House', `${w.playerName} · ₹${w.prizeAmount}`]),
  ].filter(([, winner]) => winner);

  return (
    <div className="screen">
      <div className="text-center">
        <h2 className="screen-title">{winnings.length > 0 ? '🎉 You won!' : 'Game over'}</h2>
        <p>{info.reason} ({info.totalNumbers} of 90 numbers)</p>
      </div>

      <div className="panel">
        <h3>Your result</h3>
        <div className="net" style={{ color: net > 0 ? 'var(--jade)' : 'inherit' }}>
          {net > 0 ? '+' : net < 0 ? '−' : ''}₹{Math.abs(net)}
        </div>
        <div className="rows mt-2">
          {winnings.map((w, i) => <div key={i}><span>{w.prize}</span><b>₹{w.amount}</b></div>)}
          <div><span>{ticketCount} {ticketCount === 1 ? 'ticket' : 'tickets'} at ₹{pricePerTicket}</span><b>−₹{cost}</b></div>
        </div>
      </div>

      <div className="panel">
        <h3>Winners</h3>
        {results.length > 0 ? (
          <div className="rows">{results.map(([prize, winner]) => <div key={prize}><span>{prize}</span><b>{winner}</b></div>)}</div>
        ) : <p>No prizes were claimed.</p>}
      </div>

      <button className="btn-primary w-full" onClick={onExit}>Back to Lobby</button>
    </div>
  );
}

export default GameBoard;
