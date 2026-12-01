const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ProviderError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Retries 429/5xx honoring Retry-After; never retries other 4xx. */
export async function providerFetch(url: string, init: RequestInit, attempts = 4): Promise<Response> {
  let delay = 500;
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 429 && res.status < 500) return res;
    if (i + 1 >= attempts) return res;
    const ra = Number(res.headers.get("retry-after"));
    const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : delay;
    delay *= 2;
    await sleep(wait);
  }
}
