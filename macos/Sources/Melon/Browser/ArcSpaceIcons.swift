import Foundation

/// Arc's own Space icons (`customInfo.iconType.icon`) are Ionicons 5 glyph names: "flash", "planet-outline",
/// "logo-github". Melon Space icons are emoji, so each name maps to the closest one. A name's -outline / -sharp / -circle
/// variants share their base's emoji; a name not in the table falls back to its first word ("cloud-done" → "cloud"),
/// then to none (Melon's default icon).
enum ArcSpaceIcons {
    static func emoji(for name: String) -> String? {
        var base = name.lowercased()
        for suffix in ["-outline", "-sharp"] where base.hasSuffix(suffix) { base = String(base.dropLast(suffix.count)) }
        if let e = table[base] { return e }
        if base.hasSuffix("-circle"), let e = table[String(base.dropLast(7))] { return e }
        if let first = base.split(separator: "-").first, let e = table[String(first)] { return e }
        return nil
    }

    // Every Ionicons 5 name (as shipped in Arc's icon font), without its -outline / -sharp variants.
    static let table: [String: String] = [
        // Arrows, controls and symbols
        "add": "➕", "remove": "➖", "close": "❌", "checkmark": "✅", "checkmark-done": "✅", "checkbox": "☑️",
        "alert": "❗️", "warning": "⚠️", "help": "❓", "help-buoy": "🛟", "information": "ℹ️", "at": "📧",
        "arrow-back": "⬅️", "arrow-forward": "➡️", "arrow-up": "⬆️", "arrow-down": "⬇️", "arrow-redo": "↪️",
        "arrow-undo": "↩️", "caret-back": "◀️", "caret-forward": "▶️", "caret-up": "🔼", "caret-down": "🔽",
        "chevron-back": "◀️", "chevron-forward": "▶️", "chevron-up": "🔼", "chevron-down": "🔽",
        "return-down-back": "↩️", "return-down-forward": "↪️", "return-up-back": "↩️", "return-up-forward": "↪️",
        "swap-horizontal": "↔️", "swap-vertical": "↕️", "repeat": "🔁", "shuffle": "🔀", "sync": "🔄",
        "refresh": "🔄", "reload": "🔄", "move": "✥", "resize": "↔️", "expand": "↔️", "contract": "↕️",
        "enter": "📥", "exit": "📤", "log-in": "🔑", "log-out": "🚪", "open": "↗️", "push": "📤", "download": "📥",
        "share": "📤", "share-social": "🔗", "link": "🔗", "attach": "📎", "power": "⏻", "infinite": "♾️",
        "ellipse": "⚪️", "ellipsis-horizontal": "⋯", "ellipsis-vertical": "⋮", "square": "⬛️", "triangle": "🔺",
        "shapes": "🔷", "star": "⭐️", "star-half": "⭐️", "heart": "❤️", "heart-half": "❤️", "heart-dislike": "💔",
        "radio-button-on": "🔘", "toggle": "🔘", "stop": "⏹️", "pause": "⏸️", "play": "▶️", "play-back": "⏪",
        "play-forward": "⏩", "play-skip-back": "⏮️", "play-skip-forward": "⏭️", "recording": "⏺️",
        "menu": "☰", "list": "📋", "reorder-two": "☰", "reorder-three": "☰", "reorder-four": "☰", "grid": "🔲",
        "apps": "🔲", "options": "🎛️", "filter": "🔽", "funnel": "🔽", "search": "🔍", "scan": "🔍", "locate": "🎯",
        "text": "🔤", "language": "🌐", "duplicate": "📑", "copy": "📑", "cut": "✂️", "crop": "✂️", "create": "✏️",
        "pencil": "✏️", "trash": "🗑️", "trash-bin": "🗑️", "archive": "🗃️", "save": "💾", "print": "🖨️",
        "backspace": "⌫", "keypad": "🔢", "qr-code": "🔳", "barcode": "🏷️", "pricetag": "🏷️", "pricetags": "🏷️",
        "flag": "🚩", "pin": "📌", "bookmark": "🔖", "bookmarks": "🔖", "ribbon": "🎗️", "medal": "🏅",
        "trophy": "🏆", "podium": "🏆", "shield": "🛡️", "shield-checkmark": "🛡️", "lock-closed": "🔒",
        "lock-open": "🔓", "key": "🔑", "finger-print": "🫆", "eye": "👁️", "eye-off": "🙈", "nuclear": "☢️",
        "transgender": "⚧️", "male-female": "⚥", "male": "♂️", "female": "♀️", "contrast": "🌗",
        // Communication
        "mail": "✉️", "mail-open": "📬", "mail-unread": "📩", "send": "📨", "paper-plane": "📨", "call": "📞",
        "chatbox": "💬", "chatbox-ellipses": "💬", "chatbubble": "💬", "chatbubble-ellipses": "💬",
        "chatbubbles": "💬", "megaphone": "📣", "notifications": "🔔", "notifications-off": "🔕",
        "mic": "🎙️", "mic-off": "🎙️", "radio": "📻", "wifi": "📶", "cellular": "📶", "bluetooth": "📶",
        "globe": "🌐", "earth": "🌍", "planet": "🪐", "navigate": "🧭", "compass": "🧭", "map": "🗺️",
        "location": "📍", "trail-sign": "🪧", "browsers": "🗂️",
        // Devices and tech
        "desktop": "🖥️", "laptop": "💻", "tablet-landscape": "📱", "tablet-portrait": "📱", "phone-landscape": "📱",
        "phone-portrait": "📱", "watch": "⌚️", "tv": "📺", "headset": "🎧", "game-controller": "🎮",
        "hardware-chip": "💾", "server": "🗄️", "terminal": "💻", "code": "👨‍💻", "code-slash": "👨‍💻",
        "code-working": "👨‍💻", "code-download": "👨‍💻", "git-branch": "🌿", "git-commit": "🌿", "git-compare": "🌿",
        "git-merge": "🌿", "git-network": "🌿", "git-pull-request": "🌿", "bug": "🐞", "build": "🔧",
        "construct": "🛠️", "hammer": "🔨", "cog": "⚙️", "settings": "⚙️", "battery-charging": "🔋",
        "battery-full": "🔋", "battery-half": "🔋", "battery-dead": "🪫", "flash": "⚡️", "flash-off": "⚡️",
        "flashlight": "🔦", "bulb": "💡", "magnet": "🧲", "calculator": "🧮", "speedometer": "⏱️",
        "volume-high": "🔊", "volume-medium": "🔉", "volume-low": "🔈", "volume-mute": "🔇", "volume-off": "🔇",
        "disc": "💿", "cloud": "☁️", "cloud-upload": "☁️", "cloud-download": "☁️", "cloud-done": "☁️",
        "cloud-offline": "☁️",
        // Documents and work
        "document": "📄", "documents": "📄", "document-text": "📄", "document-attach": "📄", "reader": "📄",
        "receipt": "🧾", "newspaper": "📰", "journal": "📓", "book": "📖", "library": "📚", "school": "🎓",
        "clipboard": "📋", "folder": "📁", "folder-open": "📂", "file-tray": "🗄️", "file-tray-full": "🗄️",
        "file-tray-stacked": "🗄️", "albums": "🗂️", "layers": "🗂️", "briefcase": "💼", "business": "🏢",
        "calendar": "📅", "today": "📆", "time": "🕒", "timer": "⏲️", "stopwatch": "⏱️", "alarm": "⏰",
        "hourglass": "⏳", "analytics": "📈", "bar-chart": "📊", "pie-chart": "📊", "stats-chart": "📊",
        "pulse": "📈", "trending-up": "📈", "trending-down": "📉", "cash": "💵", "card": "💳", "wallet": "👛",
        "cart": "🛒", "basket": "🧺", "easel": "🧑‍🏫", "brush": "🖌️", "color-palette": "🎨", "color-fill": "🪣",
        "color-filter": "🎨", "color-wand": "🪄", "eyedrop": "💧", "image": "🖼️", "images": "🖼️", "camera": "📷",
        "camera-reverse": "📷", "aperture": "📷", "videocam": "🎥", "film": "🎬", "musical-note": "🎵",
        "musical-notes": "🎶", "cube": "📦", "extension-puzzle": "🧩", "dice": "🎲",
        // People and body
        "person": "👤", "person-add": "👤", "person-remove": "👤", "people": "👥", "man": "👨", "woman": "👩",
        "body": "🧍", "walk": "🚶", "accessibility": "♿️", "happy": "😊", "sad": "😢", "skull": "💀",
        "hand-left": "✋", "hand-right": "✋", "thumbs-up": "👍", "thumbs-down": "👎", "ear": "👂",
        "glasses": "👓", "shirt": "👕", "fitness": "💪", "barbell": "🏋️", "bandage": "🩹", "medkit": "🩺",
        "medical": "⚕️", "thermometer": "🌡️",
        // Places, travel and nature
        "home": "🏠", "bed": "🛏️", "airplane": "✈️", "car": "🚗", "car-sport": "🏎️", "bus": "🚌", "subway": "🚇",
        "train": "🚆", "bicycle": "🚲", "boat": "⛵️", "rocket": "🚀", "golf": "⛳️", "football": "⚽️",
        "american-football": "🏈", "basketball": "🏀", "baseball": "⚾️", "tennisball": "🎾", "bonfire": "🔥",
        "flame": "🔥", "leaf": "🍃", "flower": "🌸", "rose": "🌹", "paw": "🐾", "fish": "🐟", "egg": "🥚",
        "sunny": "☀️", "partly-sunny": "⛅️", "moon": "🌙", "cloudy": "☁️", "cloudy-night": "☁️", "rainy": "🌧️",
        "thunderstorm": "⛈️", "snow": "❄️", "water": "💧", "umbrella": "☂️", "diamond": "💎", "sparkles": "✨",
        "gift": "🎁", "balloon": "🎈", "storefront": "🏪", "telescope": "🔭", "flask": "🧪", "beaker": "🧪",
        // Food and drink
        "cafe": "☕️", "pizza": "🍕", "fast-food": "🍔", "restaurant": "🍽️", "ice-cream": "🍦", "nutrition": "🍎",
        "wine": "🍷", "beer": "🍺", "pint": "🍺",
        // Brand logos: the closest thing to what the logo stands for
        "logo-apple": "🍎", "logo-apple-appstore": "🛍️", "logo-github": "🐙", "logo-gitlab": "🦊",
        "logo-bitbucket": "🪣", "logo-twitter": "🐦", "logo-youtube": "▶️", "logo-twitch": "🎮",
        "logo-discord": "🎮", "logo-steam": "🎮", "logo-xbox": "🎮", "logo-playstation": "🎮", "logo-npm": "📦",
        "logo-nodejs": "🟩", "logo-python": "🐍", "logo-javascript": "🟨", "logo-html5": "🌐", "logo-css3": "🎨",
        "logo-react": "⚛️", "logo-angular": "🅰️", "logo-vue": "🟩", "logo-ionic": "⚡️", "logo-docker": "🐳",
        "logo-google": "🔎", "logo-chrome": "🌐", "logo-firefox": "🦊", "logo-edge": "🌐", "logo-ionitron": "🤖",
        "logo-android": "🤖", "logo-windows": "🪟", "logo-tux": "🐧", "logo-slack": "💬", "logo-whatsapp": "💬",
        "logo-wechat": "💬", "logo-skype": "📞", "logo-facebook": "📘", "logo-instagram": "📸",
        "logo-snapchat": "👻", "logo-pinterest": "📌", "logo-linkedin": "💼", "logo-reddit": "👽",
        "logo-tiktok": "🎵", "logo-soundcloud": "🎵", "logo-tumblr": "📝", "logo-medium": "📝",
        "logo-wordpress": "📝", "logo-dribbble": "🏀", "logo-behance": "🎨", "logo-figma": "🎨",
        "logo-codepen": "👨‍💻", "logo-stackoverflow": "👨‍💻", "logo-electron": "⚛️", "logo-capacitor": "⚡️",
        "logo-stencil": "✏️", "logo-sass": "🎨", "logo-markdown": "📝", "logo-dropbox": "📦",
        "logo-amazon": "📦", "logo-paypal": "💳", "logo-usd": "💵", "logo-euro": "💶", "logo-yen": "💴",
        "logo-bitcoin": "🪙", "logo-flickr": "📷", "logo-vimeo": "🎬", "logo-foursquare": "📍", "logo-yahoo": "📰",
        "logo-octocat": "🐙", "logo-web-component": "🧩", "logo-vercel": "🔺", "logo-closed-captioning": "💬",
        "logo-no-smoking": "🚭", "logo-rss": "📰", "logo-buffer": "📚", "logo-designernews": "📰",
        "logo-hackernews": "📰", "logo-google-playstore": "🛍️", "logo-mastodon": "🐘", "logo-threads": "🧵",
        "logo-x": "✖️", "logo-microsoft": "🪟", "logo-pwa": "📱", "logo-tableau": "📊", "logo-laravel": "🟥",
        "logo-deno": "🦕", "logo-fastify": "⚡️", "logo-nuxt": "🟩", "logo-svelte": "🟧", "logo-ionic-pwa": "📱",
        "logo-amplify": "☁️", "logo-firebase": "🔥", "logo-vk": "💬", "logo-xing": "💼",
    ]
}
