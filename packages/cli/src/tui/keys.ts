/**
 * Raw terminal key parser: ANSI escape sequences, control keys, bracketed paste.
 */

export interface KeyEvent {
  name: string;
  /** text payload for 'char', 'paste', 'alt' */
  ch?: string;
}

const CTRL_NAMES: Record<string, string> = {
  '\x03': 'ctrl+c',
  '\x04': 'ctrl+d',
  '\x06': 'ctrl+f',
  '\x07': 'ctrl+g',
  '\x08': 'backspace',
  '\x09': 'tab',
  '\x0a': 'enter',
  '\x0b': 'ctrl+k',
  '\x0c': 'ctrl+l',
  '\x0d': 'enter',
  '\x0e': 'ctrl+n',
  '\x0f': 'ctrl+o',
  '\x02': 'ctrl+b',
  '\x10': 'ctrl+p',
  '\x12': 'ctrl+r',
  '\x14': 'ctrl+t',
  '\x15': 'ctrl+u',
  '\x17': 'ctrl+w',
  '\x18': 'ctrl+x',
  '\x19': 'ctrl+y',
  '\x1a': 'ctrl+z',
  '\x7f': 'backspace',
};

const TILDE_KEYS: Record<string, string> = {
  '1': 'home',
  '2': 'insert',
  '3': 'delete',
  '4': 'end',
  '5': 'pageup',
  '6': 'pagedown',
  '7': 'home',
  '8': 'end',
  '11': 'f1',
  '12': 'f2',
  '13': 'f3',
  '14': 'f4',
  '15': 'f5',
  '17': 'f6',
  '18': 'f7',
  '19': 'f8',
  '20': 'f9',
  '21': 'f10',
  '23': 'f11',
  '24': 'f12',
};

const LETTER_KEYS: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'shift+tab',
  P: 'f1',
  Q: 'f2',
  R: 'f3',
  S: 'f4',
};

export interface ParseResult {
  keys: KeyEvent[];
  /** incomplete trailing escape sequence / paste that should wait for more bytes */
  rest: string;
}

/**
 * Parse raw stdin chunks into key events.
 * `rest` contains an incomplete trailing sequence to be prefixed to the next chunk.
 * A lone ESC stays in `rest` — the caller should flush it as an 'escape' key after a short timeout.
 */
export function parseKeys(buffer: string): ParseResult {
  const keys: KeyEvent[] = [];
  let i = 0;
  const n = buffer.length;
  let textRun = '';
  const flushText = (): void => {
    if (textRun) {
      keys.push({ name: 'char', ch: textRun });
      textRun = '';
    }
  };

  while (i < n) {
    const ch = buffer[i];

    if (ch === '\x1b') {
      // lone ESC at the end → wait for more bytes
      if (i + 1 >= n) {
        flushText();
        return { keys, rest: buffer.slice(i) };
      }
      const next = buffer[i + 1];
      if (next === '[') {
        // CSI
        if (buffer.startsWith('[200~', i + 1)) {
          // bracketed paste
          const end = buffer.indexOf('\x1b[201~', i + 6);
          if (end === -1) {
            flushText();
            return { keys, rest: buffer.slice(i) };
          }
          flushText();
          keys.push({ name: 'paste', ch: buffer.slice(i + 6, end) });
          i = end + 6;
          continue;
        }
        // find final byte 0x40..0x7e after ESC [
        let j = i + 2;
        while (j < n) {
          const c = buffer.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) break;
          if (c < 0x20 || c > 0x3f) {
            // invalid sequence — treat ESC as escape
            break;
          }
          j++;
        }
        if (j >= n) {
          // incomplete CSI
          flushText();
          return { keys, rest: buffer.slice(i) };
        }
        const final = buffer[j];
        const params = buffer.slice(i + 2, j);
        if (final >= '@' && final <= '~') {
          flushText();
          if ((final === 'M' || final === 'm') && params.startsWith('<')) {
            // SGR mouse report (enabled for wheel scrolling): <button;col;row M/m
            const button = Number(params.slice(1).split(';')[0]);
            if (Number.isFinite(button) && final === 'M') {
              if (button === 64) keys.push({ name: 'wheelup' });
              else if (button === 65) keys.push({ name: 'wheeldown' });
            }
            i = j + 1;
            continue;
          }
          if (final === '~') {
            const parts = params.split(';');
            const name = TILDE_KEYS[parts[0]];
            if (name) keys.push({ name });
          } else if (LETTER_KEYS[final]) {
            let name = LETTER_KEYS[final];
            // modifier-encoded cursor keys: CSI 1;<mod> A/B/C/D/H/F (mod-1: 1=Shift, 2=Alt, 4=Ctrl)
            if (params.includes(';') && (name === 'up' || name === 'down' || name === 'left' || name === 'right' || name === 'home' || name === 'end')) {
              const mod = Number(params.split(';')[1]);
              const bits = Number.isFinite(mod) && mod > 1 ? mod - 1 : 0;
              const mods: string[] = [];
              if (bits & 4) mods.push('ctrl');
              if (bits & 2) mods.push('alt');
              if (bits & 1) mods.push('shift');
              if (mods.length) name = `${mods.join('+')}+${LETTER_KEYS[final]}`;
            }
            keys.push({ name });
          }
          // other finals (mouse clicks etc.) are ignored
          i = j + 1;
          continue;
        }
        // malformed: emit escape and skip the ESC only
        flushText();
        keys.push({ name: 'escape' });
        i++;
        continue;
      }
      if (next === 'O') {
        if (i + 2 >= n) {
          flushText();
          return { keys, rest: buffer.slice(i) };
        }
        const final = buffer[i + 2];
        flushText();
        const name = LETTER_KEYS[final];
        if (name) keys.push({ name });
        i += 3;
        continue;
      }
      if (next === '\x1b') {
        flushText();
        keys.push({ name: 'escape' });
        i++;
        continue;
      }
      // Alt + key
      flushText();
      keys.push({ name: 'alt', ch: next });
      i += 2;
      continue;
    }

    // CRLF → single enter
    if (ch === '\r' && buffer[i + 1] === '\n') {
      flushText();
      keys.push({ name: 'enter' });
      i += 2;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      flushText();
      const name = CTRL_NAMES[ch];
      keys.push({ name: name ?? `ctrl+${String.fromCharCode(code + 64).toLowerCase()}` });
      i++;
      continue;
    }

    textRun += ch;
    i++;
  }
  flushText();
  return { keys, rest: '' };
}

/** Convenience for tests: parse a complete input string. */
export function parseAllKeys(input: string): KeyEvent[] {
  return parseKeys(input).keys;
}

export function keyLabel(ev: KeyEvent): string {
  if (ev.name === 'char' || ev.name === 'paste' || ev.name === 'alt') return `${ev.name === 'alt' ? 'alt+' : ''}${ev.ch ?? ''}`;
  return ev.name;
}
