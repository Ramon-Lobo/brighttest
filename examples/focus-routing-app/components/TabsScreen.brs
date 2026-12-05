' A tab row (tabA, tabB) above one pane at a time: pane A (a1..a3) or pane B (b1..b4).
' Right on tabA shows pane B and focuses tabB; Left on tabB shows pane A and focuses tabA.
' Panes are built when shown and keep no focus memory: a pane always opens on its tab.
' Launch with drift=1 and Right on tabA does nothing.
sub init()
    m.top.observeField("focusedChild", "onFocusChanged")
    m.top.focusable = true
    m.ids = ["tabA", "tabB", "a1", "a2", "a3", "b1", "b2", "b3", "b4"]
    m.tables = {
        down: { tabA: "a1", a1: "a2", a2: "a3", tabB: "b1", b1: "b2", b2: "b3", b3: "b4" }
        up: { a1: "tabA", a2: "a1", a3: "a2", b1: "tabB", b2: "b1", b3: "b2", b4: "b3" }
    }
    showPane("a")
    m.started = false
end sub

sub onFocusChanged()
    if m.top.hasFocus() and not m.started then
        m.started = true
        m.top.findNode("a1").setFocus(true)
    end if
end sub

sub showPane(which as string)
    host = m.top.findNode("paneHost")
    host.removeChildrenIndex(host.getChildCount(), 0)
    count = 3
    if which = "b" then count = 4
    pane = host.createChild("Group")
    pane.id = "pane" + UCase(which)
    for i = 1 to count
        item = pane.createChild("Button")
        item.id = which + Str(i).Trim()
        item.text = UCase(which) + Str(i).Trim()
        item.minWidth = 200
        item.translation = [0, (i - 1) * 100]
    end for
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    current = Routing_current(m.top, m.ids)
    if key = "right" and current = "tabA" then
        if m.top.drift then return false
        showPane("b")
        m.top.findNode("tabB").setFocus(true)
        return true
    end if
    if key = "left" and current = "tabB" then
        showPane("a")
        m.top.findNode("tabA").setFocus(true)
        return true
    end if
    routes = Routing_table(key, m.tables)
    if routes = invalid then return false
    nextId = routes[current]
    if nextId = invalid then return false
    m.top.findNode(nextId).setFocus(true)
    return true
end function
