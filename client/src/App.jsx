import React, { useState } from 'react';
import Lobby from './components/Lobby';
import GameBoard from './components/GameBoard';

function App() {
  const [phase, setPhase] = useState('lobby');
  const [gameData, setGameData] = useState(null);

  const [notice, setNotice] = useState(null); // shown on the lobby's main screen

  const startGame = (data) => {
    setGameData(data);
    setPhase('game');
  };

  const goToLobby = (message) => {
    setNotice(typeof message === 'string' ? message : null);
    setPhase('lobby');
    setGameData(null);
  };

  return (
    <div className="flex flex-col min-h-screen">
      <main className="flex-1">
        {phase === 'lobby' ? <Lobby onStart={startGame} notice={notice} /> : <GameBoard {...gameData} onBackToLobby={goToLobby} />}
      </main>
    </div>
  );
}

export default App; 