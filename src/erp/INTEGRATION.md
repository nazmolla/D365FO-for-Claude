# ERP MCP integration

`createErpStatus(environment, dependencies?)` binds to an explicitly configured commercial-cloud
F&O origin and returns an asynchronous status check. `fno_erp_mcp_status` binds it to the
user-supplied `FNO_STUDIO_ERP_URL` environment variable and uses the existing `SignIn` instance.

## Contract and limits

- Microsoft documents `<F&O base URL>/mcp`, authenticated F&O identity and **Allowed MCP clients**:
  [connection guide](https://learn.microsoft.com/en-us/dynamics365/fin-ops-core/dev-itpro/copilot/mcp/mcp-vscode),
  [security](https://learn.microsoft.com/en-us/dynamics365/fin-ops-core/dev-itpro/copilot/mcp/mcp-security).
- Azure CLI `get-access-token` for the F&O origin as Bearer is a community-tested compatibility
  approach supplied for this task, **not Microsoft's guarantee** for this client. No first-party
  client ID is impersonated or registered by this helper. A successful token acquisition alone
  is not connection success. HTTP 401/403 is reported without changing sign-in, roles or allowed clients.
- Supports [MCP 2025-03-26 Streamable HTTP](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports),
  [initialization](https://modelcontextprotocol.io/specification/2025-03-26/basic/lifecycle) and
  [ping](https://modelcontextprotocol.io/specification/2025-03-26/basic/utilities/ping).
  JSON and SSE POST responses are supported. Other negotiated versions and legacy HTTP+SSE
  endpoint-discovery are deliberately not supported; no fallback endpoint is followed.
- For the status check only, `initialize`, `notifications/initialized`, `ping` are sent. It performs no tool discovery,
  tool invocation, data/form/API operation, arbitrary upstream forwarding or server-request execution.
  `toolsAdvertised` means only that initialization advertises a tools capability, not authorization
  to use any tool. Tool names and `readOnlyHint` are not consulted.
- Redirects are refused; tokens go only to the configured HTTPS F&O origin. Aliases, IPs, ports,
  paths, credentials, queries and fragments are refused before authentication. Sovereign clouds
  and custom domains are unsupported in this increment.
- At most three POSTs, 64 KiB per response, 32 SSE events per response, and 15 seconds overall
  by default (including sign-in; configurable up to 30 seconds). No automatic retry or polling.
  Only fixed status fields are returned: never server instructions, names, error bodies,
  session IDs, account identifiers, tokens or CLI diagnostics.
- Session IDs remain local to one check. Response streams are closed. No DELETE is sent;
  a stateful server must expire its temporary protocol session. Initialization may allocate
  protocol session state and requests may produce normal access/audit records, but no business
  operation or environment configuration change is requested.
- The existing Azure CLI provider cannot cancel an already-started CLI process. The check returns
  on its deadline and never starts HTTP after that deadline; the bounded CLI process can finish
  later. Nothing signs in interactively or changes the Azure CLI account.
- This helper does not identify an environment as production or nonproduction, and makes no
  write-protection claim about ERP MCP, its user identity, or other connectors.

The host never infers this URL from the active registry configuration or accepts a model-selected
per-call URL. Before authorized manual validation, the user signs in in their own terminal and an
administrator verifies intended-tenant F&O access and client eligibility. The check does not enable
MCP, add Allowed MCP clients, alter roles, or run `az login`.

## Read-only business tools

With `allowData` enabled, `fno_erp_find_entity_type`, `fno_erp_get_entity_metadata` and
`fno_erp_find_records` call only the corresponding fixed ERP MCP data operations. The configured
origin must match the active, ready OnlineDev environment. Queries are generated locally from
simple identifiers and filters, include a requested row limit and send one company context.
The server applies that context; its text response's company and row count are not independently
verified. No form, action, write or arbitrary forwarding tool is exposed. Contracts and Azure CLI
compatibility have not been verified against a live ERP endpoint.

Offline verification: `node --test test/erp-status.test.js test/erp-business.test.js`. The tests
bundle source in memory with the existing esbuild dependency; they write no generated bundle.
