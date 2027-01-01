/** @jest-environment node */
import { requestRoutes, type GenerateRequest } from './generateClient';

const REQUEST = {} as GenerateRequest;

/** Responds with `text` split into chunks at arbitrary places, as a network would. */
function mockStream(text: string, chunkSize = 7) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  });
  global.fetch = jest.fn().mockResolvedValue(new Response(body));
}

const run = (onProgress = jest.fn()) => requestRoutes(REQUEST, { onProgress, signal: new AbortController().signal });

describe('requestRoutes', () => {
  it('reports progress, then resolves with the routes', async () => {
    mockStream(
      '{"type":"progress","stage":"roads"}\n{"type":"progress","stage":"search","fraction":0.5}\n{"type":"result","candidates":[]}\n'
    );
    const onProgress = jest.fn();
    await expect(run(onProgress)).resolves.toEqual([]);
    expect(onProgress.mock.calls.map(([p]) => p.stage)).toEqual(['roads', 'search']);
  });

  it('rejects with the message the server sent', async () => {
    mockStream('{"type":"error","message":"No rideable roads found"}\n');
    await expect(run()).rejects.toThrow('No rideable roads found');
  });

  it('rejects when the stream ends without a result', async () => {
    mockStream('{"type":"progress","stage":"roads"}\n');
    await expect(run()).rejects.toThrow('connection dropped');
  });

  it('surfaces the server error message on non-2xx responses', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Too many requests.' }), { status: 429 })
    );
    await expect(run()).rejects.toThrow('Too many requests.');
  });
});
