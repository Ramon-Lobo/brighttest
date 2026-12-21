sub main()
  screen = CreateObject("roSGScreen")
  port = CreateObject("roMessagePort")
  screen.setMessagePort(port)
  scene = screen.CreateScene("MainScene")
  screen.show()
  clock = CreateObject("roTimespan")
  while not scene.hostDone and clock.TotalMilliseconds() < 25000
    wait(10, port)
  end while
  print "APP done=" scene.hostDone
end sub
