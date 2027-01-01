const threshold = 3
const cooldownMs = 30_000

let state = 'closed'
let failures = 0
let openUntil = null
let probeInFlight = false

function nextCall(now) {
  if (state === 'open') {
    return now >= openUntil ? '1 probe' : 'rejected'
  }
  return state === 'half-open' ? '1 probe' : 'allowed'
}

function beforeCall(now) {
  if (state === 'open') {
    if (now < openUntil) return { allowed: false, reason: 'open' }
    state = 'half-open'
    probeInFlight = true
  } else if (state === 'half-open' && probeInFlight) {
    return { allowed: false, reason: 'probe-in-flight' }
  }
  return { allowed: true, probe: state === 'half-open' }
}

function recordSuccess() {
  failures = 0
  probeInFlight = false
  state = 'closed'
}

function recordFailure(now) {
  failures += 1
  probeInFlight = false
  if (state === 'half-open' || failures >= threshold) {
    state = 'open'
    openUntil = now + cooldownMs
  }
}

function snapshot(now) {
  const cooldownLeft = openUntil === null ? null : Math.max(0, openUntil - now)
  return { state, failures, threshold, cooldownLeft, nextCall: nextCall(now) }
}

module.exports = { beforeCall, recordFailure, recordSuccess, snapshot }
