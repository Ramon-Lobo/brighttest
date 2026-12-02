' Focus memory: Down from memTop (or Up from memBottom) enters the row at the item that
' was last focused there, not always memA. Left from memA exits to the side navigation;
' Right from the navigation returns to the remembered item.
sub init()
    m.top.observeField("focusedChild", "onFocusChanged")
    m.top.focusable = true
    m.ids = ["navA", "navB", "navC", "memTop", "memA", "memB", "memC", "memBottom"]
    m.row = ["memA", "memB", "memC"]
    m.remembered = "memA"
    m.tables = {
        down: { navA: "navB", navB: "navC", memTop: "@row", memA: "memBottom", memB: "memBottom", memC: "memBottom" }
        up: { navB: "navA", navC: "navB", memBottom: "@row", memA: "memTop", memB: "memTop", memC: "memTop" }
        right: { navA: "@row", navB: "@row", navC: "@row", memA: "memB", memB: "memC", memTop: "", memBottom: "" }
        left: { memA: "navA", memB: "memA", memC: "memB" }
    }
    m.started = false
end sub

sub onFocusChanged()
    if m.top.hasFocus() and not m.started then
        m.started = true
        m.top.findNode("memTop").setFocus(true)
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    routes = Routing_table(key, m.tables)
    if routes = invalid then return false
    current = Routing_current(m.top, m.ids)
    nextId = routes[current]
    if nextId = invalid or nextId = "" then return false
    if nextId = "@row" then nextId = m.remembered
    for each id in m.row
        if id = nextId then m.remembered = id
    end for
    m.top.findNode(nextId).setFocus(true)
    return true
end function
