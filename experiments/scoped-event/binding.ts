// Generated from event.webidl (SHA-256 422db5a01a898f4fc20fa35ad2abd5a85e672ebe0fc27d0e339f6659d39323cc)
export interface Subscription {
  poll(): "empty" | "click" | "revoked" | "disposed";
  dispose(): void;
}
export interface Host {
  subscribe(target: string, event: string, options: string): Subscription | "denied" | "unsupported-overload" | "busy" | "revoked" | "unsupported-no-dom";
}
