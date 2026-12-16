# Public support and service status

## Configure the web runtime

Set these optional environment variables on the StoryTime web server. The dynamic `/support` route reads each setting at request time.

| Setting                 | Public link                  |
| ----------------------- | ---------------------------- |
| `STORYTIME_SUPPORT_URL` | Open support site            |
| `STORYTIME_STATUS_URL`  | Open the service status page |

Use an approved, publicly reachable absolute HTTPS URL with a hostname and an optional path. The route rejects invalid URLs, embedded credentials, query strings and fragments (including empty delimiters), backslashes, whitespace, and control characters. The route checks URL syntax and renders accepted values as public links with `rel="noreferrer"`. Verify destination ownership, redirects, and availability separately.

Keep secrets, tokens, signed URLs, invitation links, and family data out of both values, including the path. Rendering the StoryTime page makes no request to either destination. Selecting a link opens the destination, where adults can choose to send a message on the support site. Use synthetic data for verification.

A missing, blank, or invalid setting hides its link and shows its own unavailable message. The other setting is evaluated independently. Safety guidance, family privacy controls, and technical help remain available in every configuration.

## Validate with synthetic settings

Run this matrix in a dedicated local or preview web runtime. Use reserved `.test` hostnames and inspect the rendered page without following the placeholder links or submitting a message. For example, use `https://help.example.test/contact` and `https://status.example.test/storytime` as the valid values.

| Support setting | Status setting | Expected on `/support`                    |
| --------------- | -------------- | ----------------------------------------- |
| Unset or blank  | Unset or blank | Both unavailable messages                 |
| Valid           | Invalid        | Support link and status unavailable       |
| Invalid         | Valid          | Support unavailable and status link       |
| Valid           | Valid          | Both links with the expected public hrefs |

For invalid cases, try a relative path, HTTP, credentials, a trailing `?` or `#`, and leading or trailing whitespace. Verify that the invalid value is absent from rendered hrefs. Check both accepted links for `rel="noreferrer"` and confirm the safety, privacy, and technical guidance is still present.

## Roll back a destination

Unset or clear the affected setting in the web runtime and apply the configuration through the environment's normal restart or rollout procedure. For a known-good replacement, restore the previously approved public URL instead. Reload `/support` and verify the corresponding unavailable message or restored link. Check that the other destination still reflects its own configuration.
