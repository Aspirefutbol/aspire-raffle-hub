import { describe, expect, it } from "vitest";
import { startDurableAttachedStripeTestCalendarCheckout, type AuthorizedDurableCheckoutStore, type DurableCheckoutState } from "./stripe-test-durable-checkout";
import type { CalendarReservationSnapshot, StripeTestCheckoutConfig } from "./stripe-test-checkout";

const NOW = 1_800_000_000;
const SID = "cs_test_synthetic_only";
const reservation: CalendarReservationSnapshot = {
  id: "d1a04e38-e473-40d0-a1a0-ffbcb686b15a",
  status: "HELD", days: [10], multiplier: 5,
  baseCents: 1000, additionalImpactCents: 4000, totalCents: 5000,
};

function setup() {
  let state: DurableCheckoutState = {
    binding: "synthetic-internal-binding", reservation: structuredClone(reservation),
    intent: null, observedSessionId: null, attachedSessionId: null,
  };
  let clock = NOW;
  let revoked = false;
  const calls: string[] = [];
  const posts: { body: string; key: string | null }[] = [];
  const faults = { first: false, post: false, attach: false, revokeOnGet: false };
  const read = () => {
    if (revoked) throw new Error("private capability unavailable");
    return structuredClone(state);
  };
  const store: AuthorizedDurableCheckoutStore = {
    async readOrCommitIntent(build) {
      read();
      if (!state.intent) {
        state = { ...state, intent: build(state.reservation, clock) };
        calls.push("commit-intent");
      }
      if (faults.first) { faults.first = false; throw new Error("lost first response"); }
      return read();
    },
    async readAuthorized() { calls.push("read"); return read(); },
    async recordObserved(intent, id) {
      read();
      expect(intent).toEqual(state.intent);
      if (state.observedSessionId && state.observedSessionId !== id) throw new Error("conflict");
      state = { ...state, observedSessionId: id };
      calls.push("observe");
    },
    async attachObserved(intent, id) {
      read();
      expect(intent).toEqual(state.intent);
      expect(state.observedSessionId).toBe(id);
      state = { ...state, attachedSessionId: id, reservation: { ...state.reservation, status: "CHECKOUT_PENDING" } };
      calls.push("attach");
      if (faults.attach) { faults.attach = false; throw new Error("lost attach response"); }
    },
  };
  const request: typeof fetch = async (_input, options) => {
    const method = options?.method ?? "";
    calls.push(method);
    expect(state.intent).not.toBeNull();
    if (method === "POST") {
      posts.push({ body: String(options?.body), key: new Headers(options?.headers).get("Idempotency-Key") });
      expect(posts.at(-1)?.body).toBe(state.intent?.body);
      expect(posts.at(-1)?.key).toBe(state.intent?.idempotencyKey);
      if (faults.post) { faults.post = false; throw new Error("lost Stripe response"); }
    } else {
      expect(state.attachedSessionId).toBe(SID);
      if (faults.revokeOnGet) revoked = true;
    }
    return new Response(JSON.stringify({
      id: SID, url: "https://checkout.stripe.com/c/pay/" + SID,
      mode: "payment", livemode: false, amount_total: reservation.totalCents,
      currency: "usd", client_reference_id: reservation.id,
      expires_at: state.intent?.expiresAtEpochSeconds, status: "open",
      payment_status: "unpaid", metadata: { reservation_id: reservation.id },
    }));
  };
  const config = (): StripeTestCheckoutConfig => ({
    secretKey: "sk_test_synthetic_placeholder",
    siteOrigin: "https://synthetic.example.test", nowEpochSeconds: clock, request,
  });
  return {
    run: () => startDurableAttachedStripeTestCalendarCheckout(store, config()),
    calls, posts, faults, getState: () => state, setClock: (t: number) => { clock = t; },
    revoke: () => { revoked = true; },
  };
}

describe("durable Stripe TEST checkout orchestration (simulated ports)", () => {
  it("commits intent before POST and attaches before fresh GET without settling", async () => {
    const x = setup();
    expect((await x.run()).id).toBe(SID);
    expect(x.calls).toEqual(["commit-intent", "read", "POST", "observe", "read", "attach", "read", "GET", "read"]);
    expect(x.getState().reservation.status).toBe("CHECKOUT_PENDING");
  });
  it("recovers a lost committed first-write response using a primary read", async () => {
    const x = setup();
    x.faults.first = true;
    expect((await x.run()).id).toBe(SID);
    expect(x.posts).toHaveLength(1);
  });
  it("reuses the identical provider request on a later-clock retry after a lost POST response", async () => {
    const x = setup();
    x.faults.post = true;
    await expect(x.run()).rejects.toThrow("TEST checkout unavailable; retry or reconcile.");
    expect(x.getState().reservation.status).toBe("HELD");
    x.setClock(NOW + 60);
    expect((await x.run()).id).toBe(SID);
    expect(x.posts).toHaveLength(2);
    expect(x.posts[1]).toEqual(x.posts[0]);
  });
  it("reconciles a committed but lost attachment response before returning URL", async () => {
    const x = setup();
    x.faults.attach = true;
    expect((await x.run()).id).toBe(SID);
    expect(x.posts).toHaveLength(1);
    expect(x.getState().attachedSessionId).toBe(SID);
  });
  it("fails closed when capability is revoked during provider GET", async () => {
    const x = setup();
    x.faults.revokeOnGet = true;
    await expect(x.run()).rejects.toThrow("TEST checkout unavailable; retry or reconcile.");
    expect(x.getState().reservation.status).toBe("CHECKOUT_PENDING");
  });
  it("rejects a revoked capability before any provider call", async () => {
    const x = setup();
    x.revoke();
    await expect(x.run()).rejects.toThrow("TEST checkout unavailable; retry or reconcile.");
    expect(x.posts).toHaveLength(0);
    expect(x.getState().intent).toBeNull();
  });
  it("does not rotate the intent or issue a fresh POST outside the creation window", async () => {
    const x = setup();
    x.faults.post = true;
    await expect(x.run()).rejects.toThrow("TEST checkout unavailable; retry or reconcile.");
    x.setClock(NOW + 901);
    await expect(x.run()).rejects.toThrow("TEST checkout unavailable; retry or reconcile.");
    expect(x.posts).toHaveLength(1);
    expect(x.getState().reservation.status).toBe("HELD");
  });
});
