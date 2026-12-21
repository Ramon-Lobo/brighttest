sub main()
  screen = CreateObject("roSGScreen")
  port = CreateObject("roMessagePort")
  screen.setMessagePort(port)
  scene = screen.CreateScene("MainScene")
  screen.show()
  panel = scene.findNode("panel")
  waitFor(panel, "total", 3, port)
  print "STEP1 total=" panel.total " label=" panel.getChild(0).text " echo=" panel.echo
  panel.step = 4
  waitFor(panel, "total", 7, port)
  print "STEP2 total=" panel.total " label=" panel.getChild(0).text " sendData=" FormatJson(panel.sendData)
  panel.resetRequested = true
  waitFor(panel, "total", 0, port)
  print "STEP3 total=" panel.total " label=" panel.getChild(0).text " echo=" panel.echo
  print "DONE"
end sub

sub waitFor(node as object, field as string, expected as integer, port as object)
  clock = CreateObject("roTimespan")
  while node[field] <> expected and clock.TotalMilliseconds() < 10000
    wait(10, port)
  end while
end sub
