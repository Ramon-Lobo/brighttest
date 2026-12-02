' The keyboard keeps arrow keys inside its own grid; how many presses it takes to drain
' to an edge, and whether it hands Down to the screen, is what a device run records.
' Down from the keyboard goes to kbDone, Up from kbDone returns to the keyboard.
sub init()
    m.top.observeField("focusedChild", "onFocusChanged")
    m.top.focusable = true
    m.ids = ["kb", "kbDone"]
    m.tables = {
        down: { kb: "kbDone" }
        up: { kbDone: "kb" }
        right: {}
        left: {}
    }
    m.started = false
end sub

sub onFocusChanged()
    if m.top.hasFocus() and not m.started then
        m.started = true
        m.top.findNode("kb").setFocus(true)
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    routes = Routing_table(key, m.tables)
    if routes = invalid then return false
    nextId = routes[Routing_current(m.top, m.ids)]
    if nextId = invalid then return false
    m.top.findNode(nextId).setFocus(true)
    return true
end function
