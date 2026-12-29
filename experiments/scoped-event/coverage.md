# EventTarget projection

Generated from [event.webidl](event.webidl) at SHA-256 `422db5a01a898f4fc20fa35ad2abd5a85e672ebe0fc27d0e339f6659d39323cc`.
See the [DOM source](https://dom.spec.whatwg.org/#interface-eventtarget) and [handwritten adapter](host.ts).

- `undefined addEventListener(DOMString type, EventListener? callback, optional (AddEventListenerOptions or boolean) options = {});` → `subscribe`. The host supplies a non-null listener. Only omitted options map to default.
- `undefined removeEventListener(DOMString type, EventListener? callback, optional (EventListenerOptions or boolean) options = {});` → `dispose`. The host removes the same callback on dispose or revocation.

One trusted button click pending per host. Poll consumes it. Native returns `unsupported-no-dom`.
Excluded cases include other event or target, null callback, boolean capture, options dictionary, extra arguments.
