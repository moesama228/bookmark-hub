// FFI test double. Never activate the app, broadcast wake events, write
// preferences, register login items or request system notification permission.
#import <AppKit/AppKit.h>
#import <CoreText/CoreText.h>
#import <WebKit/WebKit.h>
#include <libproc.h>
#include <sys/resource.h>
#include <unistd.h>
typedef void (*BHAction)(void);
typedef void (*BHReply)(uint64_t, int);
static BHAction onWake, onOpen;
static int login, alerts, delivered, cleared, mode;
// Read the real, hidden status menu, not just the Rust model. A command must
// have a template icon, a browser a measured status column. Both must expose
// their full title to accessibility and keep the standard native menu item.
double probe_menu_column(void *raw, size_t index) {
  NSMenu *menu = (__bridge NSMenu *)raw;
  NSMenuItem *item = [menu itemAtIndex:(NSInteger)index];
  if (item.view || !item.image || !item.action || !item.target ||
      ![item.accessibilityLabel isEqualToString:item.title]) return -1;
  NSRange tab = [item.title rangeOfString:@"\t"];
  if (tab.location == NSNotFound) return item.image.isTemplate ? 0 : -2;
  NSAttributedString *title = item.attributedTitle;
  if (![title.string isEqualToString:item.title]) return -3;
  CTLineRef line = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)title);
  CGFloat column = CTLineGetOffsetForStringIndex(line, NSMaxRange(tab), NULL);
  CFRelease(line);
  return column;
}
int probe_menu_action(void *raw, size_t index) {
  NSMenu *menu = (__bridge NSMenu *)raw;
  NSMenuItem *item = [menu itemAtIndex:(NSInteger)index];
  return item.enabled && item.target && [NSApp sendAction:item.action to:item.target from:item];
}
void bh_frame(void *raw) {
  NSWindow *window=(__bridge NSWindow *)raw;
  window.alphaValue=0;
  window.ignoresMouseEvents=YES;
  window.excludedFromWindowsMenu=YES;
}
void probe_show(void *raw) {
  NSWindow *window=(__bridge NSWindow *)raw;
  if (window.alphaValue != 0 || !window.ignoresMouseEvents) abort();
  [window orderBack:nil];
}
void bh_observe(BHAction wake,BHAction open) {onWake=wake;onOpen=open;}
void probe_wake(void) {onWake();}
void probe_open(void) {onOpen();}
int probe_active(void) {return NSApp.isActive;}
int probe_regular(void) {return NSApp.activationPolicy == NSApplicationActivationPolicyRegular;}
// Exercise only this test process's delegate and local notification center.
void probe_dock(void) {
  // A real Dock request arrives outside the current Tauri event callback.
  dispatch_async(dispatch_get_main_queue(), ^{
    [NSApp.delegate applicationShouldHandleReopen:NSApp hasVisibleWindows:NO];
  });
}
void probe_activate(void) {
  [NSNotificationCenter.defaultCenter postNotificationName:NSApplicationDidBecomeActiveNotification
                                                   object:NSApp];
}
int probe_main_action(const char *name, void *window) {
  NSString *title = [NSString stringWithUTF8String:name];
  NSString *key = @{@"设置…":@",", @"关闭窗口":@"w", @"退出 Bookmark Hub":@"q",
                    @"同步概览":@"1", @"操作日志":@"2", @"备份与恢复":@"3"}[title];
  for (NSMenuItem *parent in NSApp.mainMenu.itemArray) {
    NSMenuItem *item = [parent.submenu itemWithTitle:title];
    if (!item) continue;
    if (key && (![item.keyEquivalent isEqualToString:key] ||
                item.keyEquivalentModifierMask != NSEventModifierFlagCommand)) return 0;
    // The transparent fixture is deliberately never the key window.
    if (item.action == @selector(performClose:) && window)
      return [NSApp sendAction:item.action to:(__bridge NSWindow *)window from:item];
    return item.enabled && item.target && [NSApp sendAction:item.action to:item.target from:item];
  }
  return 0;
}
int probe_delivered(void) {return delivered;}
int probe_cleared(void) {return cleared;}
uint64_t probe_footprint(void) {
  struct rusage_info_v6 stats = {0};
  if (proc_pid_rusage(getpid(), RUSAGE_INFO_V6, (rusage_info_t *)&stats)) return 0;
  return stats.ri_phys_footprint;
}
static WKWebView *webView(NSView *view) {
  if ([view isKindOfClass:WKWebView.class]) return (WKWebView *)view;
  for (NSView *sub in view.subviews) {
    WKWebView *found = webView(sub);
    if (found) return found;
  }
  return nil;
}
// Only the isolated WKWebView, never the user's screen or other windows.
void probe_snapshot(void *raw, const char *filename) {
  NSWindow *window = (__bridge NSWindow *)raw;
  WKWebView *view = webView(window.contentView);
  if (!view || window.alphaValue != 0 || !window.ignoresMouseEvents) abort();
  NSString *file = [NSString stringWithUTF8String:filename];
  NSButton *button = [window standardWindowButton:NSWindowCloseButton];
  NSRect rect = [button convertRect:button.bounds toView:view];
  double bottom = view.isFlipped ? NSMaxY(rect) : NSHeight(view.bounds) - NSMinY(rect);
  WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
  config.snapshotWidth = @(NSWidth(view.bounds));
  [view takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
    NSBitmapImageRep *rep = !error && image ?
      [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation] : nil;
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    BOOL ok = [png writeToFile:file atomically:YES];
    printf("PROBE {\"saved\":%s,\"closeButtonBottom\":%.2f}\n", ok ? "true":"false", bottom);
    fflush(stdout);
  }];
}
int bh_copy(const char *text) {
  if (!text || !NSThread.isMainThread) return 0;
  NSString *value=[NSString stringWithUTF8String:text];
  return value.length==6 || [value hasSuffix:@"/connector"] || [value hasSuffix:@"://extensions/"];
}
void probe_mode(int value) {mode=value;}
// The runner sets cwd to the disposable fixture. Never use system defaults.
int bh_dock_preference(int visible) {
  NSString *file = @"data/test-dock-hidden";
  if (mode == 5) visible = -1; // simulate a read-only preference
  if (visible == 0) {
    if (![[NSData data] writeToFile:file atomically:YES]) abort();
  } else if (visible == 1) {
    [NSFileManager.defaultManager removeItemAtPath:file error:NULL];
  }
  return ![NSFileManager.defaultManager fileExistsAtPath:file];
}
int bh_login(int desired) {
  if(desired==1 && mode==-1) return -1;
  if(desired>=0) login=desired && mode?2:desired;
  return login;
}
void bh_settings(int type,uint64_t context,BHReply reply) {
  (void)type;reply(context,0);
}
void bh_notifications(int desired,uint64_t context,BHReply reply) {
  if(desired>=0) alerts=desired && mode?mode:desired;
  reply(context,alerts);
}
void bh_alert(int count){
  if(alerts!=1)return;
  if(count)delivered++;
  else cleared++;
}
void bh_browser(int choice,uint64_t context,BHReply reply) {
  (void)choice;reply(context,0);
}
