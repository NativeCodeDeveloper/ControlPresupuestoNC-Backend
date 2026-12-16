import { Server } from 'socket.io';

let io = null;

/**
 * @param {import('http').Server} httpServer
 * @param {(origin: string|undefined) => boolean} originPermitido - misma regla que el CORS de Express
 */
export function initSocket(httpServer, originPermitido) {
    io = new Server(httpServer, {
        cors: {
            origin: (origin, callback) => callback(null, originPermitido(origin)),
            methods: ['GET', 'POST'],
            credentials: true,
        },
        // CORS solo aplica a long-polling: el handshake por WebSocket no lo revisa el navegador,
        // así que el Origin se valida aquí para ambos transportes.
        allowRequest: (req, callback) => callback(null, originPermitido(req.headers.origin)),
        transports: ['websocket', 'polling'],
    });

    io.on('connection', (socket) => {
        console.log(`[SOCKET] Cliente conectado: ${socket.id}`);
        socket.on('disconnect', () => {
            console.log(`[SOCKET] Cliente desconectado: ${socket.id}`);
        });
    });

    return io;
}

export function getIO() {
    return io;
}

// Emite un evento de actualización a todos los clientes conectados
export function emitUpdate(event, payload = {}) {
    if (io) io.emit(event, payload);
}
