// Automatic list and transcript reads share the same sleep boundary. A manual
// sync or mutation never passes through this gate and cannot be replayed by it.
function createPlaudBackgroundReads(power, onWake) {
  let suspended = false;
  let locked = false;
  let epoch = 0;
  let wakeTimer;
  let awaitingInteractiveWake = false;
  const deferred = () => {
    if (suspended || locked) return true;
    const state = power.getSystemIdleState(300);
    if (state === "active") awaitingInteractiveWake = false;
    return state === "locked" || awaitingInteractiveWake;
  };
  function pause() {
    epoch++;
    clearTimeout(wakeTimer);
  }
  function scheduleWake() {
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => { if (!deferred()) onWake(); }, 2000);
    wakeTimer.unref?.();
  }
  power.on("suspend", () => { suspended = true; pause(); });
  power.on("lock-screen", () => { locked = true; pause(); });
  power.on("resume", () => { suspended = false; awaitingInteractiveWake = true; epoch++; scheduleWake(); });
  power.on("unlock-screen", () => { locked = false; awaitingInteractiveWake = false; scheduleWake(); });
  return async function read(operation) {
    const started = epoch;
    const skipped = { ok: true, superseded: true };
    if (deferred()) return skipped;
    try {
      const result = await operation();
      return started === epoch && !deferred() ? result : skipped;
    } catch (error) {
      if (started !== epoch || deferred()) return skipped;
      throw error;
    }
  };
}
module.exports = { createPlaudBackgroundReads };
