export async function post(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Request failed.');
    error.status = response.status;
    if (response.status === 429) {
      const seconds = Number(response.headers.get('Retry-After'));
      if (Number.isSafeInteger(seconds) && seconds > 0) error.retryAfter = seconds;
    }
    throw error;
  }
  return data;
}

export function signInError(error) {
  if (error.status === 401) return 'Check your camera password.';
  if (error.status !== 429) return 'Could not open the viewer.';
  if (!error.retryAfter) return 'Too many attempts. Try again shortly.';
  const minutes = Math.ceil(error.retryAfter / 60);
  return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}
