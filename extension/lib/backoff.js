export function* expoBackoff(maxRetries = 3, baseMs = 500) {
  for (let i = 0; i < maxRetries; i++) {
    yield baseMs * Math.pow(2, i);
  }
}
