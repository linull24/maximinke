# Third-party notices

This repository is distributed under the MIT License (see [LICENSE](LICENSE)).

## MiniMax Code (MCode)

Parts of `dsh-plugin-compactor` are adapted from MiniMax Code, which is distributed under the MIT License:

- The token-budget model in `dsh-mcode-bundle/packages/compactor/src/budget.js` is derived from MCode's context-manager budget: the `C - O - R - S` compaction trigger, the provider input limit, and the checkpoint output budget helper.
- The loss-aware checkpoint protocol and its explicit preservation of effective commands and dead ends (approaches tried and failed, so they are not retried) in `dsh-mcode-bundle/packages/compactor/src/prompt.js` are adapted from MCode's compaction checkpoint protocol.

The upstream MIT license notice is reproduced below:

```text
MIT License

Copyright (c) 2026 MiniMax Code

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## MCode PTC QuickJS runtime and TypeScript signature compiler

Step 3 modules are adapted from MiniMax Code, distributed under the MIT License:

- `dsh-mcode-bundle/packages/ptc-quickjs/src/sandbox.js` adapts the QuickJS Wasm sandbox architecture from MCode's PTC QuickJS runtime (memory limit, interrupt-handler compute clock, deferred-promise host tool bridge, pending-job pump, teardown diagnostics handling).
- `dsh-mcode-bundle/packages/ptc-quickjs/src/signature.js` adapts the compact TypeScript tool signature rendering from MCode's PTC tool SDK renderer (object member comments, schema type mapping, local `$ref` aliases with cycle guards, deterministic ordering).

The upstream MIT license notice is the MiniMax Code notice reproduced in the section above.

## MCode MCP deferred tool search (Step 4)

Step 4 design and heuristics are derived from MiniMax Code's MCP progressive-disclosure ("tool search") subsystem, distributed under the MIT License:

- The automatic deferral threshold model in `dsh-mcode-bundle/packages/tool-search/src/threshold.js` (context-window schema ratio 0.15 and deferred catalog activation) and the next-turn/prefix-stable discovery semantics are adapted from MCode's MCP tool-search disclosure options and turn facts.
- The lexical tool-catalog search behavior and activation-list persistence pattern in `dsh-mcode-bundle/packages/tool-search/src/search-index.js` and `src/activation-state.js` are modeled on MCode's MCP search index and discovered-tool tracking, rewritten for dsh's Cordis/session-event seams.

The upstream MIT license notice is the MiniMax Code notice reproduced in the section above.

## quickjs-emscripten and QuickJS

`dsh-plugin-ptc-quickjs` depends on `quickjs-emscripten@0.31.0` (MIT), which embeds MIT-licensed QuickJS Wasm builds. Their upstream license texts:

```text
The MIT License

quickjs-emscripten copyright (c) 2019-2024 Jake Teton-Landis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


QuickJS Javascript Engine

Copyright (c) 2017-2021 Fabrice Bellard
Copyright (c) 2017-2021 Charlie Gordon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## dsh Web UI spike package

`dsh-plugin-ui-spike` is original maximinke code written against dsh's public Cordis, client-module, slot, command, and Session projection APIs. It copies no upstream source code and adds no runtime dependency; the hand-written `window.__ModuleLoader__.load` bundle follows the documented dsh client-module contract and the packaging style of existing external dsh plugins. No new third-party attribution is required for this spike.

## maximinke dsh Web UI package

`dsh-plugin-ui` is original maximinke code written against dsh's public Cordis, client-module, slot, command, Session projection and loopback webserver contracts, and consumes the Bunny ledger records already in session logs. It copies no upstream source code and adds no runtime dependency (the hand-written browser bundle only requires React through the dsh client module loader). No new third-party attribution is required for this package.
