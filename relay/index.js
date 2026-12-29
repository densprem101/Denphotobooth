/* Den relay: one Room (Durable Object) per Pair Code. Only the Pages _worker.js can reach it, after checking the room token. */
import { DurableObject } from 'cloudflare:workers';
export class Room extends DurableObject {
  constructor(ctx, env) { super(ctx, env); ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); }
  other(role) { return this.ctx.getWebSockets(role === 'host' ? 'guest' : 'host'); }
  tell(list, text) { for (const s of list) { try { s.send(text); } catch (e) { /* closing */ } } }
  async fetch(req) {
    const url = new URL(req.url), role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
    if (url.pathname === '/poke') { this.tell(this.ctx.getWebSockets(role), '{"_poll":1}'); return new Response('ok'); }
    for (const old of this.ctx.getWebSockets(role)) { try { old.close(4000, 'replaced'); } catch (e) { /* gone */ } }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    const peers = this.other(role);
    server.send(JSON.stringify({ _peer: peers.length > 0 })); this.tell(peers, '{"_peer":true}');
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'den' } });
  }
  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 24000) return;
    const [role] = this.ctx.getTags(ws), peers = this.other(role);
    if (peers.length) this.tell(peers, msg); else this.tell([ws], JSON.stringify({ _miss: msg }));   // the sender then saves it over HTTP
  }
  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) { const [role] = this.ctx.getTags(ws); if (!this.ctx.getWebSockets(role).some((s) => s !== ws && s.readyState === 1)) this.tell(this.other(role), '{"_peer":false}'); try { ws.close(1000); } catch (e) { /* closed */ } }
}
export default { fetch: () => new Response('Not found', { status: 404 }) };
