// A developer who builds instrumented apps keeps BRIGHTTEST_HUB_TOKEN exported in their shell. Studio reads it and
// starts a real instrument hub, so tests that expect "no hub" (NO_HUB 503, the lease log lines) fail on that machine
// and pass on CI. Tests that need a token set their own through the env they pass in.
delete process.env.BRIGHTTEST_HUB_TOKEN
