/**
 * A minimal TFTP server, for the one job it is needed for: a Grandstream unit in
 * recovery asks for a firmware file by name, and the name is the only reliable
 * statement of which model and build that unit expects.
 *
 * Read-only, no options negotiation, 512-byte blocks — the subset a bootloader
 * speaks. Every request is logged with its peer address, because the log *is* the
 * evidence: it says what the unit asked for and whether it took the transfer.
 */
import dgram from 'node:dgram';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const OP = { RRQ: 1, WRQ: 2, DATA: 3, ACK: 4, ERROR: 5 };
const BLOCK = 512;

/** A TFTP request filename, with any path or mode stripped. */
export function requestedFile(packet) {
  if (!packet || packet.length < 4) return null;
  const opcode = packet.readUInt16BE(0);
  if (opcode !== OP.RRQ && opcode !== OP.WRQ) return null;
  const end = packet.indexOf(0, 2);
  if (end < 0) return null;
  const name = packet.slice(2, end).toString('utf8');
  return { opcode, name: basename(name), mode: packet.slice(end + 1, packet.indexOf(0, end + 1)).toString('utf8') };
}

/**
 * Serve one directory over TFTP. Returns the server plus a `close()`.
 *
 * @param {{ port?: number, host?: string, dir: string, log?: (line: string) => void }} options
 */
export async function serveTftp({ port = 69, host = '0.0.0.0', dir, log = () => {} } = {}) {
  const root = resolve(dir);
  const socket = dgram.createSocket('udp4');
  const transfers = new Map();

  const reply = (message, rinfo) => socket.send(message, rinfo.port, rinfo.address);
  const errorPacket = (code, message) => {
    const out = Buffer.alloc(4 + message.length + 1);
    out.writeUInt16BE(OP.ERROR, 0);
    out.writeUInt16BE(code, 2);
    out.write(message, 4, 'utf8');
    return out;
  };

  const start = (name, rinfo) => {
    const target = join(root, basename(name));
    if (!existsSync(target)) {
      log(`RRQ ${name} from ${rinfo.address} -> not in ${root}`);
      reply(errorPacket(1, 'File not found'), rinfo);
      return;
    }
    const size = statSync(target).size;
    log(`RRQ ${name} from ${rinfo.address}:${rinfo.port} -> serving ${size} bytes from ${target}`);
    const key = `${rinfo.address}:${rinfo.port}`;
    const chunks = [];
    const stream = createReadStream(target);
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      const buffer = Buffer.concat(chunks);
      const total = Math.max(1, Math.ceil(buffer.length / BLOCK));
      const transfer = { buffer, block: 1, total, rinfo, timer: null };
      transfers.set(key, transfer);
      const first = Buffer.alloc(4 + Math.min(BLOCK, buffer.length));
      first.writeUInt16BE(OP.DATA, 0);
      first.writeUInt16BE(1, 2);
      buffer.copy(first, 4, 0, Math.min(BLOCK, buffer.length));
      reply(first, rinfo);
      log(`  sent block 1/${total}`);
    });
    stream.on('error', () => {
      log(`RRQ ${name} -> could not be read`);
      reply(errorPacket(2, 'Access violation'), rinfo);
    });
  };

  socket.on('message', (packet, rinfo) => {
    const request = requestedFile(packet);
    const key = `${rinfo.address}:${rinfo.port}`;
    if (request) {
      if (request.opcode === OP.WRQ) {
        log(`WRQ ${request.name} from ${rinfo.address} -> refused (read-only)`);
        reply(errorPacket(2, 'Read-only server'), rinfo);
        return;
      }
      start(request.name, rinfo);
      return;
    }
    if (packet.length >= 4 && packet.readUInt16BE(0) === OP.ACK) {
      const transfer = transfers.get(key);
      if (!transfer) return;
      const acked = packet.readUInt16BE(2);
      if (acked < transfer.block) return;
      if (transfer.block >= transfer.total) {
        transfers.delete(key);
        log(`  transfer complete (${transfer.buffer.length} bytes)`);
        return;
      }
      transfer.block += 1;
      const offset = (transfer.block - 1) * BLOCK;
      const slice = transfer.buffer.subarray(offset, Math.min(offset + BLOCK, transfer.buffer.length));
      const out = Buffer.alloc(4 + slice.length);
      out.writeUInt16BE(OP.DATA, 0);
      out.writeUInt16BE(transfer.block, 2);
      slice.copy(out, 4);
      reply(out, rinfo);
    }
  });

  await new Promise((resolveListen, reject) => {
    socket.once('error', reject);
    socket.bind(port, host, () => {
      socket.off('error', reject);
      resolveListen();
    });
  });

  return {
    address: socket.address(),
    close: () => new Promise((done) => socket.close(done)),
  };
}
