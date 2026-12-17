export function writeJsonEvent(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

export function emitEvent(onEvent, fields) {
  const event = { time: new Date().toISOString(), ...fields };
  try {
    onEvent(event);
  } catch {
    // A logging failure must not change the outcome of an HTTP request or Job.
  }
}
