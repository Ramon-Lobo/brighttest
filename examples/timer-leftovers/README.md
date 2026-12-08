# timer-leftovers

A tiny generic app whose specs leave Timers, Animations and Tasks running on purpose. It is the fixture for the
leftover report (`LEFTOVERS` lines, see `docs/writing-tests/timers-and-leftovers.md`) and for measuring what such leftovers
cost a run. Eight `@SGNode` suites, ten tests each; most of them start something they never stop.

    cd examples/timer-leftovers
    node ../../bin/cli.js            # prints a leftover report per suite (needs the patched engines)
    node ../../bin/cli.js --leftovers stop

Needs the patched `@ramonlobo/brs-node` and `@ramonlobo/rooibos-roku` builds that carry the leftover report; on a
device or a stock engine every test passes and nothing is reported.
