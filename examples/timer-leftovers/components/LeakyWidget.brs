' A widget with the usual leaks: a repeating Timer it starts in init and never stops, and a sizeable
' tree that the Timer's observer keeps reachable for as long as the Timer runs.
sub init()
    m.payload = []
    for i = 0 to 59
        row = CreateObject("roSGNode", "Group")
        for j = 0 to 9
            label = CreateObject("roSGNode", "Label")
            label.text = "row " + i.toStr() + " col " + j.toStr()
            row.appendChild(label)
        end for
        m.top.appendChild(row)
        m.payload.push(row)
    end for
    m.heartbeat = m.top.findNode("heartbeat")
    m.heartbeat.observeField("fire", "onHeartbeat")
    m.heartbeat.control = "start"
end sub

sub onHeartbeat()
    m.top.beats = m.top.beats + 1
end sub

' Observer for the Timers and Animations the specs start.
sub onLeakFire()
    m.top.beats = m.top.beats + 1
end sub
