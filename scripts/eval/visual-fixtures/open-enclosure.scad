variant = "reference";

difference() {
    cube([40, 30, 20]);
    translate([2, 2, 2]) cube([36, 26, 20]);

    if (variant == "reference")
        translate([25, -1, 6]) cube([8, 4, 6]);
    if (variant == "wrong-side")
        translate([37, 12, 6]) cube([4, 8, 6]);
}
