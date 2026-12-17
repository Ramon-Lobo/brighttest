sub init()
  m.top.findNode("ticker").control = "start"
  registry = m.global.registry
  tiles = registry.tiles
  tiles.push(m.top)
  registry.tiles = tiles
end sub
