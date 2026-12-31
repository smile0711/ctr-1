import { readFileSync } from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { io as connect, Socket } from 'socket.io-client';
import { Container } from 'typedi';

import { MemberService } from '../services';
import { attachSocketServer, SOCKET_PATH } from './socket-server';

describe('socket server', () => {
  const memberService = { decodeMemberToken: jest.fn(), getPrimaryRoleName: jest.fn() };
  let server: http.Server;
  let io: ReturnType<typeof attachSocketServer>;
  let clients: Socket[];

  /** Resolves with the next payload of the given event. */
  const next = (socket: Socket, event: string): Promise<any> =>
    new Promise(resolve => socket.once(event, resolve));

  const open = async (transports = ['websocket']): Promise<Socket> => {
    const { port } = server.address() as AddressInfo;
    const socket = connect(`http://127.0.0.1:${port}`, {
      path: SOCKET_PATH, transports, forceNew: true, reconnection: false,
    });
    clients.push(socket);
    await next(socket, 'connect');
    return socket;
  };

  /** Connects two members to the same room, and waits until both are in it. */
  const openRoom = async (): Promise<Socket[]> => {
    const [ann, bob] = [await open(), await open()];
    ann.emit('JOIN', { room: 8, token: 'ann' });
    ann.emit('SE', 'joined');
    await next(ann, 'SE');
    // the last thing a new member receives is the position of the others
    const joined = next(bob, 'AV');
    bob.emit('JOIN', { room: 8, token: 'bob' });
    await joined;
    return [ann, bob];
  };

  beforeEach(async () => {
    process.env.ASSETS_DIR = path.join(__dirname, '../../../spa/assets');
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    memberService.decodeMemberToken.mockImplementation((token: string) => {
      const id = ['ann', 'bob'].indexOf(token) + 1;
      if (!id) throw new Error('jwt malformed');
      return { id, username: token, avatar: { id } };
    });
    memberService.getPrimaryRoleName.mockResolvedValue([{ name: 'Colony Leader' }]);
    Container.reset();
    Container.set(MemberService, memberService as unknown as MemberService);
    clients = [];
    server = http.createServer();
    io = attachSocketServer(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    clients.forEach(client => client.close());
    await new Promise<void>(resolve => io.close(() => resolve()));
  });

  test('sends the SPA version, not the API version', async () => {
    const { port } = server.address() as AddressInfo;
    const socket = connect(`http://127.0.0.1:${port}`, { path: SOCKET_PATH, forceNew: true });
    clients.push(socket);
    const { version } = await next(socket, 'VERSION');
    const spaPackage = path.join(__dirname, '../../../spa/package.json');
    expect(version).toBe(JSON.parse(readFileSync(spaPackage, 'utf8')).version);
  });

  test('works over polling, when a proxy does not allow websockets', async () => {
    const socket = await open(['polling']);
    socket.emit('JOIN', { room: 8, token: 'ann' });
    socket.emit('CHAT', { msg: 'hi' });
    expect((await next(socket, 'CHAT')).msg).toBe('hi');
  });

  test('shows the role from the database, not the one the browser sent', async () => {
    const [ann, bob] = await openRoom();
    const received = next(bob, 'CHAT');
    ann.emit('CHAT', { msg: 'hi', role: 'Admin', exp: 5, msg_id: 3 });
    expect(await received).toEqual({
      username: 'ann', id: 3, msg: 'hi', role: 'Colony Leader', new: true, exp: 5,
    });
    expect(memberService.getPrimaryRoleName).toHaveBeenCalledWith(1);
  });

  test('sends messages without a role when it is hidden, unset or unavailable', async () => {
    const [ann, bob] = await openRoom();
    const say = async (role?: string) => {
      const received = next(bob, 'CHAT');
      ann.emit('CHAT', { msg: 'hi', role });
      return (await received).role;
    };
    expect(await say()).toBe('');
    memberService.getPrimaryRoleName.mockResolvedValue([]);
    expect(await say('Admin')).toBe('');
    memberService.getPrimaryRoleName.mockRejectedValue(new Error('database down'));
    expect(await say('Admin')).toBe('');
  });

  test('blocks banned words and members who have not joined', async () => {
    const [ann, bob] = await openRoom();
    const stranger = await open();
    stranger.emit('JOIN', { room: 8, token: 'forged' });
    stranger.emit('CHAT', { msg: 'from a stranger' });
    const received = next(bob, 'CHAT');
    ann.emit('CHAT', { msg: 'shit' });
    await new Promise(resolve => setTimeout(resolve, 100));
    ann.emit('CHAT', { msg: 'clean' });
    expect((await received).msg).toBe('clean');
  });

  test('relays movement, shared events, shared objects and leaving', async () => {
    const [ann, bob] = await openRoom();
    let received = next(bob, 'AV');
    ann.emit('AV', { pos: [1, 2, 3], id: 'spoofed' });
    expect(await received).toEqual({ id: ann.id, pos: [1, 2, 3] });

    received = next(ann, 'SE');
    ann.emit('SE', { name: 'door' });
    expect(await received).toEqual({ name: 'door' });

    received = next(bob, 'SO');
    ann.emit('SO', { obj_id: 4 });
    expect(await received).toEqual({ obj_id: 4 });

    received = next(bob, 'AV:del');
    ann.close();
    expect((await received).username).toBe('ann');
  });

  test('gives new members the people already in the room', async () => {
    const [ann] = await openRoom();
    const late = await open();
    const seen: string[] = [];
    late.on('AV:new', event => seen.push(event.username));
    late.emit('JOIN', { room: 8, token: 'bob' });
    const received = next(late, 'SE');
    late.emit('SE', 'joined');
    await received;
    expect(seen.sort()).toEqual(['ann', 'bob']);
    expect(ann.connected).toBe(true);
  });

  test('sends alerts and object updates to everyone else', async () => {
    const [ann, bob] = [await open(), await open()];
    let received = next(bob, 'new-security-alert');
    ann.emit('security-alert', { place: 1 });
    expect(await received).toEqual({ data: { place: 1 } });
    received = next(bob, 'moderation_event');
    ann.emit('moderation', { type: 'ban' });
    expect(await received).toEqual({ data: { type: 'ban' } });
    received = next(bob, 'update-object');
    ann.emit('update-object', { obj_id: 1, place_id: 2, extra: 'dropped' });
    expect(await received).toEqual({ obj_id: 1, place_id: 2 });
  });

  test('survives malformed messages', async () => {
    const [ann, bob] = await openRoom();
    const hostile = await open();
    const events = ['JOIN', 'AV', 'SE', 'SO', 'CHAT', 'update-object', 'security-alert',
      'moderation', 'unsubscribe'];
    for (const event of events) {
      hostile.emit(event);
      for (const payload of [null, 1, 'x', [], {}, { room: {}, token: 'ann' }, { msg: {} }]) {
        hostile.emit(event, payload);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    const received = next(bob, 'CHAT');
    ann.emit('CHAT', { msg: 'still here' });
    expect((await received).msg).toBe('still here');
  });
});
