// Pure AppKit presentation. Keep this adapter in isolated test builds as well.
#import <AppKit/AppKit.h>

// -1 reads the live policy. Changing policy must leave the settings window
// open and must not turn a background application into the frontmost app.
int bh_dock_visibility(void *raw, int visible) {
    if (!raw || !NSThread.isMainThread) return -1;
    NSWindow *window = (__bridge NSWindow *)raw;
    NSApplicationActivationPolicy policy = visible ? NSApplicationActivationPolicyRegular
                                                  : NSApplicationActivationPolicyAccessory;
    if (visible >= 0 && NSApp.activationPolicy != policy) {
        BOOL canHide = window.canHide;
        BOOL focused = window.isKeyWindow;
        window.canHide = NO;
        BOOL changed = [NSApp setActivationPolicy:policy];
        window.canHide = canHide;
        if (changed && focused) [window makeKeyAndOrderFront:nil];
    }
    return NSApp.activationPolicy == NSApplicationActivationPolicyRegular;
}

// Switching apps with Cmd-Tab activates NSApp without a Dock reopen event.
// Register once for the application lifetime, independent of its windows.
int bh_on_activation(void (*activate)(void)) {
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidBecomeActiveNotification
        object:NSApp queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
            (void)note;
            activate();
        }];
    return NSApp.isActive;
}

uint32_t bh_accent(void) {
    if (!NSThread.isMainThread) return UINT32_MAX;
    NSColor *color = [NSColor.controlAccentColor colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
    if (!color) return UINT32_MAX;
    return (uint32_t)lround(color.redComponent * 255) << 16 |
           (uint32_t)lround(color.greenComponent * 255) << 8 |
           (uint32_t)lround(color.blueComponent * 255);
}

// Mutate only presentation, leaving AppKit's menu tracking, key navigation,
// VoiceOver and Tauri's target/action dispatch in place.
void bh_menu_symbol(void *raw, size_t index, const char *name) {
    NSMenu *menu = (__bridge NSMenu *)raw;
    if (!NSThread.isMainThread || index >= (size_t)menu.numberOfItems) return;
    NSMenuItem *item = [menu itemAtIndex:(NSInteger)index];
    NSImage *image = [NSImage imageWithSystemSymbolName:[NSString stringWithUTF8String:name]
                              accessibilityDescription:nil];
    if (image) item.image = image;
}

void bh_menu_columns(void *raw) {
    if (!raw || !NSThread.isMainThread) return;
    NSMenu *menu = (__bridge NSMenu *)raw;
    NSFont *font = menu.font;
    NSDictionary *attrs = @{NSFontAttributeName:font};
    CGFloat widest = 0;
    for (NSMenuItem *item in menu.itemArray) {
        NSRange tab = [item.title rangeOfString:@"\t"];
        if (tab.location == NSNotFound) continue;
        NSString *name = [item.title substringToIndex:tab.location];
        widest = MAX(widest, [name sizeWithAttributes:attrs].width);
    }
    if (!widest) return;

    // A common tab stop keeps the status aligned even at a larger menu font.
    // Reserve room for five full-width glyphs so opening a longer status
    // doesn't shift the rest of the menu.
    CGFloat column = ceil(widest + 2.5 * font.pointSize);
    // The leading image, checkmark area and edge insets are outside the label.
    menu.minimumWidth = ceil(column + 5 * font.pointSize + 64);
    NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
    style.tabStops = @[[[NSTextTab alloc] initWithTextAlignment:NSTextAlignmentLeft
                                                    location:column options:@{}]];
    for (NSMenuItem *item in menu.itemArray) {
        if (![item.title containsString:@"\t"]) continue;
        item.attributedTitle = [[NSAttributedString alloc] initWithString:item.title
             attributes:@{NSFontAttributeName:font, NSParagraphStyleAttributeName:style}];
    }
}
