sub onScreenName()
    kinds = { nested: "NestedPanel", flat: "FlatPanel", lists: "ListsScreen", keyboard: "KeyboardScreen", memory: "MemoryScreen", tabs: "TabsScreen" }
    kind = kinds[m.top.screenName]
    if kind = invalid then kind = "NestedPanel"
    stage = m.top.findNode("stage")
    panel = stage.createChild(kind)
    panel.translation = [100, 0]
    panel.drift = m.top.drift
    if kind = "TabsScreen" then panel.selectDrift = m.top.selectDrift
    panel.setFocus(true)
end sub
