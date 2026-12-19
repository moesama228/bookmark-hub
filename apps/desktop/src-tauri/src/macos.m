// AppKit adapters. No persistent credentials or bookmark content cross this boundary.
#import <AppKit/AppKit.h>
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>

static NSString *const BHAlerts = @"BookmarkHubIncidentNotifications";
static NSString *const BHHideDock = @"BookmarkHubHideDock";
static NSString *const BHAlertID = @"bookmark-hub.needs-review";
typedef void (*BHAction)(void);
typedef void (*BHReply)(uint64_t, int);

// Store the opt-out, so a missing preference keeps the normal Dock entry.
int bh_dock_preference(int visible) {
    NSUserDefaults *prefs = NSUserDefaults.standardUserDefaults;
    if (visible >= 0) [prefs setBool:!visible forKey:BHHideDock];
    return ![prefs boolForKey:BHHideDock];
}

static BOOL bundled(void) {
    NSBundle *b = NSBundle.mainBundle;
    return b.bundleIdentifier.length && [b.bundleURL.pathExtension isEqualToString:@"app"];
}

@interface BHNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic) BHAction open;
@end
@implementation BHNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notice
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))reply {
    reply(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
  didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))reply {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        dispatch_async(dispatch_get_main_queue(), ^{ self.open(); });
    }
    reply();
}
@end

void bh_observe(BHAction wake, BHAction open) {
    static BHNotificationDelegate *delegate;
    static id observer;
    if (observer) return;
    observer = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:NSOperationQueue.mainQueue
        usingBlock:^(NSNotification *note) { (void)note; wake(); }];
    if (!bundled()) return;
    delegate = [BHNotificationDelegate new];
    delegate.open = open;
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
}

// Even a valid main app can get NotFound before its first login-item record.
// Keep this distinct from the unavailable result for an unbundled executable.
static SMAppServiceStatus loginState(SMAppService *item) {
    SMAppServiceStatus status = item.status;
    return status == SMAppServiceStatusNotFound ? SMAppServiceStatusNotRegistered : status;
}

// -1 queries the OS. Do not create an item until a user explicitly enables it.
int bh_login(int desired) {
    @autoreleasepool {
        if (!bundled()) return 3;
        SMAppService *item = SMAppService.mainAppService;
        if (!item) return -1;
        SMAppServiceStatus status = loginState(item);
        if (desired == 1 && status == SMAppServiceStatusNotRegistered) {
            // A concurrent change in System Settings can also satisfy the request.
            [item registerAndReturnError:NULL];
            status = item.status;
            if (status != SMAppServiceStatusEnabled && status != SMAppServiceStatusRequiresApproval)
                return -1;
        } else if (desired == 0 && (status == SMAppServiceStatusEnabled ||
                                    status == SMAppServiceStatusRequiresApproval)) {
            BOOL removed = [item unregisterAndReturnError:NULL];
            status = item.status;
            if (removed && status == SMAppServiceStatusNotFound) return 0;
            if (status != SMAppServiceStatusNotRegistered) return -1;
        }
        return (int)status;
    }
}

void bh_frame(void *raw) {
    if (!raw || !NSThread.isMainThread || !bundled()) return;
    NSWindow *window = (__bridge NSWindow *)raw;
    NSString *name = @"BookmarkHubMain";
    [window setFrameUsingName:name];
    [window setFrameAutosaveName:name];
}

void bh_settings(int notifications, uint64_t context, BHReply reply) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!notifications) {
            [SMAppService openSystemSettingsLoginItems];
            reply(context, 1);
        } else {
            BOOL opened = [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:
                @"x-apple.systempreferences:com.apple.Notifications-Settings.extension"]];
            reply(context, opened ? 1 : 0);
        }
    });
}

static void readAlerts(UNUserNotificationCenter *center, uint64_t context, BHReply reply) {
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        BOOL allowed = settings.authorizationStatus == UNAuthorizationStatusAuthorized ||
                       settings.authorizationStatus == UNAuthorizationStatusProvisional;
        BOOL visible = settings.alertSetting == UNNotificationSettingEnabled &&
                       settings.alertStyle != UNAlertStyleNone;
        reply(context, !allowed ? 2 : visible ? 1 : 4);
    }];
}

static void clearAlert(void) {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center removePendingNotificationRequestsWithIdentifiers:@[BHAlertID]];
    [center removeDeliveredNotificationsWithIdentifiers:@[BHAlertID]];
}

void bh_notifications(int desired, uint64_t context, BHReply reply) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!bundled()) { reply(context, 3); return; }
        NSUserDefaults *prefs = NSUserDefaults.standardUserDefaults;
        if (desired == 0) {
            [prefs setBool:NO forKey:BHAlerts];
            clearAlert();
            reply(context, 0);
            return;
        }
        if (desired == -1 && ![prefs boolForKey:BHAlerts]) {
            reply(context, 0);
            return;
        }
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        if (desired == 1) {
            [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                completionHandler:^(BOOL granted, NSError *error) {
                    (void)granted;
                    // Preserve the choice if the OS requires a separate approval.
                    if (!error) [prefs setBool:YES forKey:BHAlerts];
                    if (error) reply(context, -1);
                    else readAlerts(center, context, reply);
                }];
        } else {
            readAlerts(center, context, reply);
        }
    });
}

void bh_alert(int count) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!bundled() || ![NSUserDefaults.standardUserDefaults boolForKey:BHAlerts]) return;
        if (count == 0) { clearAlert(); return; }
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = @"书签变更需要确认";
        content.body = @"有浏览器已暂停自动写入。点此查看原因和处理方案。";
        UNNotificationRequest *notice = [UNNotificationRequest requestWithIdentifier:BHAlertID
            content:content trigger:nil];
        [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:notice
            withCompletionHandler:^(NSError *error) {
                if (error) NSLog(@"Bookmark Hub notification unavailable (%ld)", (long)error.code);
            }];
    });
}

// Writes only after an explicit copy action, without reading the clipboard.
int bh_copy(const char *text) {
    @autoreleasepool {
        if (!text || !NSThread.isMainThread) return 0;
        NSString *value = [NSString stringWithUTF8String:text];
        if (!value.length) return 0;
        NSPasteboard *clipboard = NSPasteboard.generalPasteboard;
        [clipboard clearContents];
        return [clipboard setString:value forType:NSPasteboardTypeString] ? 1 : 0;
    }
}

// Fixed identities and URLs only. Never pass untrusted schemes or launch arguments.
void bh_browser(int choice, uint64_t context, BHReply reply) {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSArray *ids = @[@"com.google.Chrome", @"com.microsoft.edgemac", @"com.citrolabs.ego.lite"];
        NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
        NSURL *app = [workspace URLForApplicationWithBundleIdentifier:ids[choice]];
        if (!app) { reply(context, 0); return; }
        NSArray *pages = @[@"chrome://extensions/", @"edge://extensions/", @"ego://extensions/"];
        NSURL *page = [NSURL URLWithString:pages[choice]];
        [workspace openURLs:@[page] withApplicationAtURL:app
              configuration:NSWorkspaceOpenConfiguration.configuration
          completionHandler:^(NSRunningApplication *running, NSError *error) {
            reply(context, running && !error ? 1 : -1);
        }];
    });
}
