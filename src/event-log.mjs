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

// Never serialize exceptions: even a nested cause may contain user data.
export function reportInternalError() {
  console.error(JSON.stringify({
    time: new Date().toISOString(), level: 'error', event: 'internal_error',
    outcome: 'error', failureCode: 'unexpected_error',
  }));
}
