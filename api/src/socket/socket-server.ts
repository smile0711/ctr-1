import * as badwords from 'badwords-list';
import { readFileSync } from 'fs';
import { Server as HttpServer } from 'http';
import * as path from 'path';
import { Server, Socket } from 'socket.io';
import { Container } from 'typedi';

import { MemberService } from '../services';

/** Under /api so that it reaches this process through the existing /api proxy rule. */
export const SOCKET_PATH = '/api/socket.io';

type RoomId = string | number;
type Payload = Record<string, any>;

/** What we know about each connected socket. */
interface SocketUser {
  pos: unknown;
  rot: unknown;
  avatar?: unknown;
  memberId?: number;
  room?: RoomId;
  username?: string;
}

function isObject(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRoomId(value: unknown): value is RoomId {
  return typeof value === 'number' || (typeof value === 'string' && value !== '');
}

/**
 * Reads the version of the SPA, which browsers compare with their own to detect updates.
 * This must not be the version of the API.
 */
function getSpaVersion(): string | undefined {
  try {
    const file = path.join(process.env.ASSETS_DIR, '..', 'package.json');
    return JSON.parse(readFileSync(file, 'utf8')).version;
  } catch (error) {
    console.error('Could not read the SPA version:', error.message);
    return undefined;
  }
}

/**
 * Adds the chat and 3D multiplayer socket server to the given HTTP server.
 * Connected users are kept in memory, so the API must run as a single process.
 * @param httpServer server to attach to
 * @returns the socket.io server
 */
export function attachSocketServer(httpServer: HttpServer): Server {
  const memberService = Container.get(MemberService);
  const spaVersion = getSpaVersion();
  const users = new Map<string, SocketUser>();
  const io = new Server(httpServer, {
    path: SOCKET_PATH,
    pingInterval: 10000,
    pingTimeout: 30000,
    serveClient: false,
  });

  io.on('connection', (socket: Socket) => {
    const user: SocketUser = { pos: [0, 0, 0], rot: [0, 1, 0, 0] };
    users.set(socket.id, user);

    /**
     * Registers an event handler that can't crash the API: an error thrown by a socket.io
     * handler is otherwise uncaught, and would end the whole process.
     */
    const on = (event: string, handler: (data: any) => void | Promise<void>): void => {
      socket.on(event, async (data: unknown) => {
        try {
          await handler(data);
        } catch (error) {
          console.error(`Socket event ${event} failed:`, error);
        }
      });
    };

    if (spaVersion) socket.emit('VERSION', { version: spaVersion });

    on('JOIN', data => {
      if (!isObject(data) || !isRoomId(data.room)) return;
      let session;
      try {
        session = memberService.decodeMemberToken(data.token);
      } catch (error) {
        console.error('invalid token!');
        return;
      }
      const { room } = data;
      user.avatar = session.avatar;
      user.memberId = session.id;
      user.room = room;
      user.username = session.username as string;

      // inform other members of the room that someone joined
      socket.to(room as string).emit('AV:new', {
        id: socket.id,
        avatar: user.avatar,
        username: user.username,
      });
      socket.join(room as string);

      // provide the new user with data about the current users in the room
      for (const id of io.sockets.adapter.rooms.get(room as string) || []) {
        const other = users.get(id);
        if (id === socket.id || !other) continue;
        socket.emit('AV:new', { id, avatar: other.avatar, username: other.username });
        socket.emit('AV', { id, pos: other.pos, rot: other.rot });
      }
      console.log(`User '${user.username}' entered room ${room}`);
    });

    // avatar movement and gestures
    on('AV', data => {
      if (!isObject(data)) return;
      if (user.room) socket.to(user.room as string).emit('AV', { ...data, id: socket.id });
      if (data.pos) user.pos = data.pos;
      if (data.rot) user.rot = data.rot;
    });

    // shared events
    on('SE', data => {
      if (user.room) io.to(user.room as string).emit('SE', data);
    });

    // shared objects
    on('SO', data => {
      if (user.room) socket.to(user.room as string).emit('SO', data);
    });

    on('update-object', data => {
      if (!isObject(data)) return;
      socket.broadcast.emit('update-object', {
        obj_id: data.obj_id,
        place_id: data.place_id,
        member_username: data.member_username,
        buyer_username: data.buyer_username,
      });
    });

    on('security-alert', data => {
      socket.broadcast.emit('new-security-alert', { data });
    });

    on('moderation', data => {
      socket.broadcast.emit('moderation_event', { data });
    });

    on('CHAT', async data => {
      if (!isObject(data) || typeof data.msg !== 'string' || !data.msg) return;
      // the user may change rooms during the role lookup
      const { memberId, room, username } = user;
      if (!room || !memberId) return;

      if (data.msg.match(badwords.regex)) {
        console.log(`${username} used a banned word in ${room}`);
        return;
      }

      // The browser only says whether to show a role. Which role always comes from the database.
      let role = '';
      if (data.role) {
        try {
          const roles: any = await memberService.getPrimaryRoleName(memberId);
          role = roles[0]?.name || '';
        } catch (error) {
          console.error('Chat role lookup failed:', error.message);
        }
      }

      io.to(room as string).emit('CHAT', {
        username,
        id: data.msg_id,
        msg: data.msg,
        role,
        new: true,
        exp: data.exp,
      });
    });

    const announceLeaving = (): void => {
      if (!user.room) return;
      socket.to(user.room as string).emit('AV:del', { id: socket.id, username: user.username });
    };

    on('unsubscribe', () => {
      if (!user.room) return;
      socket.leave(user.room as string);
      announceLeaving();
      console.log(`User '${user.username}' left ${user.room}`);
    });

    on('disconnect', () => {
      announceLeaving();
      users.delete(socket.id);
      console.log(`User '${user.username}' disconnected`);
    });
  });

  return io;
}
