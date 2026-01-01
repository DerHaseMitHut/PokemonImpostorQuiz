import React, { useEffect, useMemo, useState } from 'react';
import { getSocket } from './socket';
import JoinCard from './components/JoinCard.jsx';
import RoomView from './components/RoomView.jsx';

export default function App() {
  const socket = useMemo(() => getSocket(), []);
  const [conn, setConn] = useState(socket.connected);
  const [roomState, setRoomState] = useState(null);
  const [me, setMe] = useState(() => {
    return {
      playerId: localStorage.getItem('ptq_playerId') || null,
      name: localStorage.getItem('ptq_name') || '',
      code: localStorage.getItem('ptq_code') || ''
    };
  });
  const [status, setStatus] = useState('');

  useEffect(() => {
    const onConnect = () => setConn(true);
    const onDisconnect = () => setConn(false);
    const onRoom = (st) => setRoomState(st);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('room:state', onRoom);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('room:state', onRoom);
    };
  }, [socket]);

  // Attempt auto-rejoin
  useEffect(() => {
    if (!conn) return;
    const code = me.code?.trim();
    if (!code) return;
    socket.emit('room:join', { code, name: me.name, playerId: me.playerId }, (res) => {
      if (!res?.ok) {
        localStorage.removeItem('ptq_code');
        setMe((m) => ({ ...m, code: '' }));
        setRoomState(null);
      } else {
        localStorage.setItem('ptq_playerId', res.playerId);
        localStorage.setItem('ptq_code', res.code);
        setMe((m) => ({ ...m, playerId: res.playerId, code: res.code }));
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn]);

  const doCreate = (name) => {
    setStatus('Erstelle Raum...');
    socket.emit('room:create', { name, playerId: me.playerId }, (res) => {
      if (!res?.ok) return setStatus('Fehler beim Erstellen.');
      localStorage.setItem('ptq_playerId', res.playerId);
      localStorage.setItem('ptq_name', name);
      localStorage.setItem('ptq_code', res.code);
      setMe({ playerId: res.playerId, name, code: res.code });
      setStatus('');
    });
  };

  const doJoin = (code, name) => {
    setStatus('Trete bei...');
    socket.emit('room:join', { code, name, playerId: me.playerId }, (res) => {
      if (!res?.ok) return setStatus('Raum nicht gefunden oder Join fehlgeschlagen.');
      localStorage.setItem('ptq_playerId', res.playerId);
      localStorage.setItem('ptq_name', name);
      localStorage.setItem('ptq_code', res.code);
      setMe({ playerId: res.playerId, name, code: res.code });
      setStatus('');
    });
  };

  const doLeave = () => {
    const code = me.code;
    const playerId = me.playerId;
    if (code && playerId) {
      socket.emit('room:leave', { code, playerId }, () => {});
    }
    localStorage.removeItem('ptq_code');
    setMe((m) => ({ ...m, code: '' }));
    setRoomState(null);
  };

  const inRoom = Boolean(me.code);

  return (
    <div className="container">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <div className="row" style={{ gap: 10 }}>
          <div style={{ fontWeight: 800, fontSize: 18 }}>Pokémon Team Quiz</div>
          <span className="badge">{conn ? 'online' : 'offline'}</span>
          {inRoom && roomState?.code && <span className="badge">Room: {roomState.code}</span>}
        </div>
        {inRoom ? <button onClick={doLeave}>Verlassen</button> : null}
      </div>

      {!inRoom ? (
        <JoinCard defaultName={me.name} status={status} onCreate={doCreate} onJoin={doJoin} />
      ) : (
        <RoomView socket={socket} me={me} room={roomState} />
      )}
    </div>
  );
}
