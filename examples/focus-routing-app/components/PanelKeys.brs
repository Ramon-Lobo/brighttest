' Panel routing for NestedPanel and FlatPanel. The panel, not the nodes, decides
' where focus goes. "toggle" is a 3-item LabelList: it moves between its own items
' and hands Up/Down to the panel only at its first/last item (no wrapping).
sub init()
    m.top.observeField("focusedChild", "onFocusChanged")
    m.top.focusable = true
    m.ids = ["saveA", "fieldA", "saveB", "fieldB", "toggle", "saveC", "fieldC", "apply", "clear1", "clear2", "clear3", "clear4"]
    m.tables = {
        down: { saveA: "saveB", saveB: "toggle", toggle: "saveC", saveC: "apply", apply: "clear1" }
        up: { saveB: "saveA", toggle: "saveB", saveC: "toggle", apply: "saveC", clear1: "apply", clear2: "apply", clear3: "apply", clear4: "apply" }
        right: { saveA: "fieldA", saveB: "fieldB", saveC: "fieldC", clear1: "clear2", clear2: "clear3", clear3: "clear4" }
        left: { fieldA: "saveA", fieldB: "saveB", fieldC: "saveC", clear2: "clear1", clear3: "clear2", clear4: "clear3" }
    }
    Routing_fillList(m.top.findNode("toggle"), ["Server", "On", "Off"])
    m.started = false
end sub

sub onFocusChanged()
    if m.top.hasFocus() and not m.started then
        m.started = true
        m.top.findNode("saveA").setFocus(true)
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    routes = Routing_table(key, m.tables)
    if routes = invalid then return false
    current = Routing_current(m.top, m.ids)
    nextId = routes[current]
    ' drift variant: Down from saveB skips the toggle and lands on saveC
    if m.top.drift and key = "down" and current = "saveB" then nextId = "saveC"
    if nextId = invalid then return false
    m.top.findNode(nextId).setFocus(true)
    return true
end function
