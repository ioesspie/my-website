'use strict';

// Logging that is friendly to both a terminal and systemd-journald.
// When running under systemd (JOURNAL_STREAM is set) a "<N>" priority prefix is emitted so
// `journalctl -p err` shows only failures. Otherwise an ISO timestamp is prefixed.

const PRIORITY = { error: 3, warn: 4, info: 6 };
const useJournal = () => Boolean(process.env.JOURNAL_STREAM);

function emit(level, msg) {
  const stream = level === 'info' ? process.stdout : process.stderr;
  if (useJournal()) {
    stream.write(`<${PRIORITY[level]}>${msg}\n`);
  } else {
    stream.write(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}\n`);
  }
}

module.exports = {
  info: (m) => emit('info', m),
  warn: (m) => emit('warn', m),
  error: (m) => emit('error', m)
};
