# Optional account integration

ADC works with its own accounts, device identity and OAuth grants. It does not
require Zioon, a Plugin Host, or an application identity provider.

The operator may configure a trusted OIDC provider:

| Variable | Default / meaning |
| --- | --- |
| `ADC_AUTH_APP_NAME` | `Agent Device Cloud`; login and authentication email name |
| `ADC_AUTH_COOKIE_PREFIX` | `adc`; keep stable across restarts |
| `ADC_ACCOUNT_OIDC_ISSUER` | Unset; enables optional identity federation |
| `ADC_ACCOUNT_OIDC_CLIENT_ID` | Required with issuer |
| `ADC_ACCOUNT_OIDC_CLIENT_SECRET` | Optional, according to IdP client type |
| `ADC_ACCOUNT_OIDC_PROVIDER_ID` | `account`; callback suffix |
| `ADC_ACCOUNT_OIDC_NAME` | `Account`; provider display name |

Register `<ADC_PUBLIC_URL>/api/auth/callback/<provider-id>` at the IdP. Existing
deployments using `/callback/zioon` must explicitly set provider ID `zioon`
before upgrading. Provider IDs and cookie prefixes are identity namespaces;
changing them is not a cosmetic rename. Verified email ownership remains
required to link an existing account. Failed callbacks do not restart login.

For browser file and terminal access, configure `ADC_WORKSPACE_ORIGINS` with
the permitted application origins. Delegated applications still follow normal
OAuth grants and workspace consent. For trusted owner applications, configure
**both** `ADC_WORKSPACE_DIRECT_ORIGINS` and `ADC_WORKSPACE_DIRECT_REDIRECT_URIS`
(comma-separated, exact URLs). For example:

```sh
ADC_WORKSPACE_DIRECT_ORIGINS=https://editor.example.com
ADC_WORKSPACE_DIRECT_REDIRECT_URIS=https://editor.example.com/oauth/device-return
```

All registered callback URLs of a client must match the explicit callback list
and allowed origins. An application name, same-origin URL, or `/` path alone
does not establish trust. Lists default to empty. Removing an allowed origin
invalidates existing direct workspace sessions. Apply configuration changes by
restarting the control plane; ordinary application grants remain independent.

Applications whose callback includes variable navigation state may explicitly
configure `ADC_WORKSPACE_DIRECT_NAVIGATION_QUERY_KEYS` (comma-separated names,
empty by default). Only those query keys are removed for destination comparison;
all other query values, the complete path and origin still match the configured
callback. Use this only for in-app navigation identifiers, never redirect URLs.
Zioon uses `space,zionSession` to return to the original conversation.

The separately enabled hosted account product (`ZIOON_ACCOUNT_ISSUER`) retains
its compatibility defaults. It is an optional integration, not a prerequisite
for standalone ADC installations.
