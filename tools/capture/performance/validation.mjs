export function denseArray(value) {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

export const identifier = value => typeof value === 'string' && value.trim().length > 0;
export const digest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
