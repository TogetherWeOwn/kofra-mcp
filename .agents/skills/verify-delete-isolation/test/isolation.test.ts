import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { connect } from "../../../../test/helpers";

const inputs = (["legacy", "modern"] as const).flatMap((era) =>
  (["bucket_delete", "key_revoke"] as const).flatMap((tool) =>
    (["allow", "deny", "decline"] as const).map((outcome) => ({ era, tool, outcome })),
  ),
);
type Input = (typeof inputs)[number];
type Caller = "A" | "B";

function* schedules(a: number, b: number, prefix: Caller[] = []): Generator<Caller[]> {
  if (!a && !b) yield prefix;
  if (a) yield* schedules(a - 1, b, [...prefix, "A"]);
  if (b) yield* schedules(a, b - 1, [...prefix, "B"]);
}

const steps = ({ outcome }: Input) => (outcome === "decline" ? 1 : 3);
const cases = inputs.flatMap((a) =>
  inputs.flatMap((b) =>
    Array.from(schedules(steps(a), steps(b)), (order) => ({ a, b, order, trace: order.join("") })),
  ),
);

async function* invoke(id: Caller, { era, tool, outcome }: Input) {
  const opening = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<Request>();
  const reply = Promise.withResolvers<Response>();
  const send = vi.fn((request: Request) => {
    sent.resolve(request.clone());
    return reply.promise;
  });
  const open = async () => {
    opening.resolve();
    await ready.promise;
    return {
      send,
      async abort() {
        reply.reject(new Error("Cancelled"));
      },
      [Symbol.dispose]() {},
    };
  };
  const authorization = `Bearer synthetic-${id}`;
  const client = await connect(era, undefined, authorization, "/mcp", {
    PRIVATE_API: { get: () => ({ getEntrypoint: () => ({ open }) }) },
  });
  onTestFinished(() => client.close());

  const bucket = `bucket-${id.toLowerCase()}`;
  const key_id = id.repeat(16);
  const { target, path, success } =
    tool === "bucket_delete"
      ? { target: { bucket }, path: `buckets/${bucket}`, success: { deleted: true, bucket } }
      : { target: { key_id }, path: `keys/${key_id}`, success: { revoked: true, key_id } };
  const confirm = outcome !== "decline";
  const idempotency_key = `write-${id}`;
  const result = client.callTool({
    name: tool,
    arguments: { ...target, confirm, idempotency_key },
  });
  const first = await Promise.race([opening.promise, result]);
  if (!confirm) {
    expect(first?.isError, `${id} must refuse before open`).toBe(true);
    expect(first?.structuredContent).toBeUndefined();
    return;
  }
  expect(first, `${id} must reach open`).toBeUndefined();
  yield;

  ready.resolve();
  const request = await Promise.race([sent.promise, result]);
  if (!(request instanceof Request)) throw new Error(`${id} returned before send`);
  expect(
    {
      method: request.method,
      url: request.url,
      bearer: request.headers.get("Authorization"),
      key: request.headers.get("Idempotency-Key"),
    },
    `${id} sent the wrong DELETE`,
  ).toEqual({
    method: "DELETE",
    url: `https://api.kofra.app/v1/${path}`,
    bearer: authorization,
    key: idempotency_key,
  });
  yield;

  const request_id = `req_${id.toLowerCase().repeat(26)}`;
  const denied = outcome === "deny";
  reply.resolve(
    denied
      ? Response.json({ code: "insufficient_scope", status: 403, request_id }, { status: 403 })
      : new Response(null, { status: 204 }),
  );
  const answer = await result;
  expect(send).toHaveBeenCalledOnce();
  expect(Boolean(answer.isError)).toBe(denied);
  expect(answer.content).toHaveLength(1);
  const [part] = answer.content;
  if (part?.type !== "text") throw new Error(`${id} expected a text result`);
  if (denied) {
    expect(answer.structuredContent).toBeUndefined();
    expect(part.text).toMatch(/^insufficient_scope:/);
    expect(part.text.match(/req_[a-z0-9]+/g)).toEqual([request_id]);
  } else {
    expect(JSON.parse(part.text), `${id} received the wrong result`).toEqual(success);
    if (answer.structuredContent !== undefined)
      expect(answer.structuredContent, `${id} received the wrong structured result`).toEqual(
        success,
      );
  }
}

afterEach(() => vi.unstubAllGlobals());

it.each(cases)(
  "A $a.era $a.tool $a.outcome B $b.era $b.tool $b.outcome $trace",
  async ({ a, b, order }) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
    const calls = { A: invoke("A", a), B: invoke("B", b) };
    await order.reduce(async (previous, id, index) => {
      await previous;
      const { done } = await calls[id].next();
      expect(done).toBe(index === order.lastIndexOf(id));
    }, Promise.resolve());
    expect(fetch).not.toHaveBeenCalled();
  },
);
