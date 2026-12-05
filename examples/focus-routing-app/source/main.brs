' Launch parameters:
'   contentId  screen to show: nested (default), flat, lists, keyboard, memory, tabs
'   drift      "1" swaps one route on the panel screens and stops Right on tabA; "2" stops Select on b1 (see README)
sub Main(args as dynamic)
    screen = CreateObject("roSGScreen")
    port = CreateObject("roMessagePort")
    screen.setMessagePort(port)
    scene = screen.CreateScene("FocusScene")
    name = "nested"
    drift = false
    selectDrift = false
    if type(args) = "roAssociativeArray"
        if args.contentId <> invalid and args.contentId <> "" then name = args.contentId
        if args.drift <> invalid and args.drift = "1" then drift = true
        if args.drift <> invalid and args.drift = "2" then selectDrift = true
    end if
    scene.drift = drift
    scene.selectDrift = selectDrift
    scene.screenName = name
    screen.show()
    while true
        msg = wait(0, port)
        if type(msg) = "roSGScreenEvent"
            if msg.isScreenClosed() then return
        end if
    end while
end sub
