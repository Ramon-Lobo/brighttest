sub init()
  m.timer = createObject("roSGNode", "Timer")
  m.timer.duration = 60
  m.timer.repeat = true
end sub

sub onGo()
  m.timer.control = "start"
end sub
