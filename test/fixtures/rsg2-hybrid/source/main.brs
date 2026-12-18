' Boilerplate that mounts the scene. Excluded from the headless build (sourceGlobs) as in the other fixtures.
sub main()
  screen = createObject("roSGScreen")
  port = createObject("roMessagePort")
  screen.setMessagePort(port)
  screen.createScene("BaseAppScene")
  screen.show()
  while true
    msg = wait(0, port)
    if type(msg) = "roSGScreenEvent" and msg.isScreenClosed() then return
  end while
end sub
