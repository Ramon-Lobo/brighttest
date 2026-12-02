' Shared helpers for screens that route focus themselves in onKeyEvent.
' The set of nodes and the routes are invisible to ECP, so a map or a flow
' author has to read this code (that is the point of the fixture).

function Routing_current(top as object, ids as object) as string
    for each id in ids
        node = top.findNode(id)
        if node <> invalid and node.isInFocusChain() then return id
    end for
    return ""
end function

function Routing_table(key as string, tables as object) as dynamic
    if key = "down" then return tables.down
    if key = "up" then return tables.up
    if key = "right" then return tables.right
    if key = "left" then return tables.left
    return invalid
end function

sub Routing_fillList(list as object, titles as object)
    root = CreateObject("roSGNode", "ContentNode")
    for each title in titles
        item = root.createChild("ContentNode")
        item.title = title
    end for
    list.content = root
end sub
