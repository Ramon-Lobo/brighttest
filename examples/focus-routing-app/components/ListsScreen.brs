' Side navigation (navA..navC) on the left; Left from the first list is the exit to it.
' Lists move between their own items and hand Left/Right to this screen.
sub init()
    m.top.observeField("focusedChild", "onFocusChanged")
    m.top.focusable = true
    m.ids = ["navA", "navB", "navC", "plainList", "wrapList"]
    m.tables = {
        down: { navA: "navB", navB: "navC" }
        up: { navB: "navA", navC: "navB" }
        right: { navA: "plainList", navB: "plainList", navC: "plainList", plainList: "wrapList" }
        left: { plainList: "navA", wrapList: "plainList" }
    }
    Routing_fillList(m.top.findNode("plainList"), ["Plain 1", "Plain 2", "Plain 3", "Plain 4"])
    Routing_fillList(m.top.findNode("wrapList"), ["Wrap 1", "Wrap 2", "Wrap 3", "Wrap 4"])
    m.started = false
end sub

sub onFocusChanged()
    if m.top.hasFocus() and not m.started then
        m.started = true
        m.top.findNode("plainList").setFocus(true)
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
