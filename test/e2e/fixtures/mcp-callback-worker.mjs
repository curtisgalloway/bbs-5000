// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Test entry only: production validates and signs the original HTTPS callback.
// The fixture substitutes its final network hop with the test's local receiver.
// Neither production entry point imports this file.
import worker, { BoardDO } from "../../../packages/worker/src/index.ts";

const networkFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "receiver.example.com") {
    const port = url.searchParams.get("test_port") ??
      (typeof BBS_TEST_RECEIVER_PORT === "undefined" ? undefined : String(BBS_TEST_RECEIVER_PORT));
    if (!port || !/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
      throw new Error("invalid test receiver port");
    }
    url.protocol = "http:";
    url.hostname = "127.0.0.1";
    url.port = port;
    url.searchParams.delete("test_port");
    return networkFetch(input instanceof Request ? new Request(url, input) : url, init);
  }
  return networkFetch(input, init);
};

export { BoardDO };
export default worker;
