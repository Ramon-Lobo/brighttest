' headless_runner.brs — runs Rooibos-authored suites HEADLESSLY (no device, no SceneGraph).
'
' It reuses Rooibos's OWN compiled runtime (BaseTestSuite assertions, TestResult, RuntimeConfig)
' but replaces the scene-based TestRunner with a plain driver: instantiate each suite, walk its
' groups/testCases metadata, run each test method, and read the recorded result.
'
' Runs under @rokucommunity/brs (or brs-node) against the transpiled `out/` build. Tests that need
' real SceneGraph nodes (@SGNode) won't work here — those are the device-only (Rooibos) subset.

sub Main()
    RBSH_Run()
end sub

' Ignore and solo: the suite, group and test ignore flags are honoured (Rooibos stores them as isIgnored on the
' suite, the group and the test). Solo works the same way: when any suite, group or test is solo, only tests
' under a solo suite, group or test run. Only the per-test flags can differ from the stock scene runner in how
' a solo group inside an ignored suite is treated: ignore always wins here.
'
' Crash isolation: each setup hook, each test and each teardown hook runs inside try/catch. A crash fails only
' the test or hook that threw (reported by name with its message) and the run goes on, so the summary line
' always counts it.
'
' The result line carries a per-run nonce (RBSH_Nonce, staged by the CLI); the CLI accepts only a line with it.
sub RBSH_Run()
    config = rooibos_RuntimeConfig()
    suiteMap = config.getTestSuiteClassMap()

    passed = 0
    failed = 0
    skipped = 0

    ' First pass: construct every suite and find out whether anything is solo.
    suites = []
    anySolo = false
    for each suiteName in suiteMap
        ctor = suiteMap[suiteName]

        ' @SGNode suites build a real SceneGraph node in their constructor (roSGNode), which doesn't
        ' exist headless. Constructing one throws — treat that as "device-only, skip".
        suite = invalid
        try
            suite = ctor()
        catch e
            skipped = skipped + 1
            print "SKIP " + suiteName + " (requires a device — SceneGraph/@SGNode suite)"
            continue for
        end try

        ' Belt-and-suspenders: if it constructed but is flagged as a node test, skip it too.
        if suite.nodeName <> invalid and suite.nodeName <> ""
            skipped = skipped + 1
            print "SKIP " + suiteName + " (SceneGraph @SGNode suite — runs on device only)"
            continue for
        end if

        if suite.isSolo = true then anySolo = true
        for each group in suite.groupsData
            if group.isSolo = true then anySolo = true
            for each tc in group.testCases
                if tc.isSolo = true then anySolo = true
            end for
        end for
        suites.push({ name: suiteName, suite: suite })
    end for

    for each entry in suites
        suiteName = entry.name
        suite = entry.suite
        if suite.isIgnored = true then continue for

        print "SUITE " + suiteName

        ' suite-level setup (@BeforeAll equivalent)
        err = RBSH_CallIfPresent(suite, suite.setupFunctionName)
        if err <> "" then
            failed = failed + 1
            print "  FAIL " + suiteName + " > setup -- crashed: " + err
        end if

        for each group in suite.groupsData
            if group.isIgnored = true then continue for

            err = RBSH_CallIfPresent(suite, group.setupFunctionName)
            if err <> "" then
                failed = failed + 1
                print "  FAIL " + group.name + " > setup -- crashed: " + err
            end if

            for each tc in group.testCases
                if tc.isIgnored = true then
                    continue for
                end if
                if anySolo and not (suite.isSolo = true or group.isSolo = true or tc.isSolo = true) then
                    continue for
                end if

                label = group.name + " > " + tc.name
                if tc.isParamTest = true then
                    label = label + " " + RBSH_ParamsToStr(tc.rawParams)
                end if

                result = rooibos_TestResult(tc)
                suite.currentResult = result
                suite.currentAssertLineNumber = 0

                crashMsg = RBSH_CallIfPresent(suite, group.beforeEachFunctionName)
                if crashMsg <> "" then
                    crashMsg = "beforeEach crashed: " + crashMsg
                else
                    try
                        RBSH_Invoke(suite, tc)
                    catch e
                        crashMsg = "crashed: " + RBSH_ErrMsg(e)
                    end try
                end if

                if crashMsg <> "" then
                    failed = failed + 1
                    print "  FAIL " + label + " -- " + crashMsg
                else if result.isFail = true then
                    failed = failed + 1
                    print "  FAIL " + label + " -- " + result.getMessage()
                else
                    passed = passed + 1
                    print "  PASS " + label
                end if

                err = RBSH_CallIfPresent(suite, group.afterEachFunctionName)
                if err <> "" then
                    failed = failed + 1
                    print "  FAIL " + label + " (afterEach) -- crashed: " + err
                end if
            end for

            err = RBSH_CallIfPresent(suite, group.tearDownFunctionName)
            if err <> "" then
                failed = failed + 1
                print "  FAIL " + group.name + " > tearDown -- crashed: " + err
            end if
        end for

        err = RBSH_CallIfPresent(suite, suite.tearDownFunctionName)
        if err <> "" then
            failed = failed + 1
            print "  FAIL " + suiteName + " > tearDown -- crashed: " + err
        end if
    end for

    print "__RESULT__ nonce=" + RBSH_Nonce() + " suite=rooibos passed=" + passed.toStr() + " failed=" + failed.toStr() + " skipped=" + skipped.toStr()
end sub

function RBSH_ErrMsg(e as dynamic) as string
    msg = ""
    if e <> invalid and e.message <> invalid then msg = e.message
    if msg = "" then msg = "unknown error"
    ' keep the FAIL line on one line so the CLI parser reads it
    return msg.replace(chr(10), " ").replace(chr(13), " ")
end function

' Invoke a test method by name, binding m to the suite. Handles @params arity 0..6.
sub RBSH_Invoke(suite as object, tc as object)
    fn = tc.funcName
    if tc.isParamTest = true and tc.rawParams <> invalid then
        p = tc.rawParams
        n = p.count()
        if n = 0 then
            suite[fn]()
        else if n = 1 then
            suite[fn](p[0])
        else if n = 2 then
            suite[fn](p[0], p[1])
        else if n = 3 then
            suite[fn](p[0], p[1], p[2])
        else if n = 4 then
            suite[fn](p[0], p[1], p[2], p[3])
        else if n = 5 then
            suite[fn](p[0], p[1], p[2], p[3], p[4])
        else
            suite[fn](p[0], p[1], p[2], p[3], p[4], p[5])
        end if
    else
        suite[fn]()
    end if
end sub

' Calls a hook when present. Returns "" on success, or the crash message.
function RBSH_CallIfPresent(suite as object, fnName as dynamic) as string
    try
        if fnName <> invalid and fnName <> "" and suite[fnName] <> invalid then
            suite[fnName]()
        end if
    catch e
        return RBSH_ErrMsg(e)
    end try
    return ""
end function

function RBSH_ParamsToStr(rawParams as dynamic) as string
    if rawParams = invalid then return ""
    out = "["
    for i = 0 to rawParams.count() - 1
        if i > 0 then out = out + ","
        item = rawParams[i]
        if type(item) = "roString" or type(item) = "String" then
            out = out + item
        else if item = invalid then
            out = out + "invalid"
        else
            out = out + RBSH_AnyToStr(item)
        end if
    end for
    return out + "]"
end function

function RBSH_AnyToStr(v as dynamic) as string
    t = type(v)
    if t = "Integer" or t = "roInt" or t = "roInteger" then return v.toStr()
    if t = "Boolean" or t = "roBoolean"
        if v then return "true"
        return "false"
    end if
    if t = "Float" or t = "roFloat" or t = "Double" or t = "roDouble" then return Str(v).trim()
    return "<" + t + ">"
end function
