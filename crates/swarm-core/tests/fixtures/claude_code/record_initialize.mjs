// Serves the control protocol only and records the `initialize` request it
// receives (`recordInitialize`), so a test can compare the
// `appendSystemPrompt` the adapter sent with the bytes it counted.
// Synthetic; no capture.
export const config = { recordInitialize: true };
