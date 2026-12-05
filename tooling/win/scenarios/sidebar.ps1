# The sidebar toggle works both ways although it sits in the strip the window drags by.
Clear-Overlays
Click 600 20; Shot "01-start"
Click 21 20; Shot "02-hidden"
Click 21 20; Shot "03-shown"
State "after toggling"
