# Security policy

MultiBrand Agents (MBA) runs on your own computer, listens only on `127.0.0.1`, and starts AI agent CLIs that can read, and with tool restrictions off also change, the folders you link. Security reports are welcome.

## Reporting a vulnerability

Please do **not** open a public issue for a security problem. Use GitHub's **Report a vulnerability** button (Security → Advisories) on this repository to send a private report. Include:

- what an attacker could do and under which settings (for example tool restrictions on or off, platform);
- steps to reproduce, ideally with a scratch folder and demo data;
- the MBA commit, your OS and Node.js version, and the agent CLI versions involved.

You will get an acknowledgement as soon as the maintainer can look at it; fixes are released as normal commits with a note in the advisory.

## Scope

In scope: the local web server and its sign-in, the sandbox/jail profiles, the implementation pipeline (private repository, test gate, delivery), secret storage, and the MCP/CLI bridge.

Out of scope: problems inside the third-party agent CLIs or model providers themselves, and anything that needs an attacker who already controls your user account.

## Supported versions

Only the latest commit on the default branch is supported.
