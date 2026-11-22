# luci-app-mihomo

Standalone OpenWrt feed for the Mihomo LuCI application.

The package lives in the `luci-app-mihomo/` subdirectory because the
OpenWrt feed scanner expects packages as subdirectories of the feed root.
The Makefile includes `$(TOPDIR)/feeds/luci/luci.mk` directly, so the
package does not need to be copied into the upstream `luci` feed.
