sub init()
  if not m.global.hasField("registry") then
    registry = createObject("roSGNode", "ContentNode")
    registry.addFields({ tiles: [] })
    m.global.addFields({ registry: registry })
  end if
end sub

function makeContent(tag as string) as object
  root = createObject("roSGNode", "ContentNode")
  for i = 0 to 5
    child = createObject("roSGNode", "ContentNode")
    child.title = tag + i.toStr()
    root.appendChild(child)
  end for
  return root
end function

function itemBegin(kind as string) as boolean
  m.global.registry.tiles = []
  m.list = createObject("roSGNode", kind)
  m.list.itemComponentName = "ItemTile"
  m.list.itemSize = [200, 100]
  m.list.itemSpacing = [10, 10]
  if kind = "MarkupGrid" then
    m.list.numColumns = 3
    m.list.numRows = 2
  else
    m.list.numRows = 3
  end if
  m.top.appendChild(m.list)
  m.list.content = makeContent("first-")
  return true
end function

function itemSetContent(tag as string) as boolean
  m.list.content = makeContent(tag)
  return true
end function

function itemReport() as string
  tiles = m.global.registry.tiles
  title = "none"
  if tiles.count() > 0 and tiles[0].itemContent <> invalid then title = tiles[0].itemContent.title
  return "tiles=" + tiles.count().toStr() + " firstTileTitle=" + title
end function
